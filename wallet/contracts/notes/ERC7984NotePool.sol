// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC7984} from "../interfaces/IERC7984.sol";
import {IERC7984Receiver} from "../interfaces/IERC7984Receiver.sol";
import {IERC7984NotePool} from "../interfaces/IERC7984NotePool.sol";

/// @dev The functions of an ERC-7984 ERC-20 wrapper (`ERC7984ERC20Wrapper`) the pool uses.
interface IERC7984ERC20WrapperFunctions {
    function underlying() external view returns (address);
    function wrap(address to, uint256 amount) external returns (bytes32);
    function unwrap(address from, address to, bytes32 amount) external returns (bytes32 unwrapRequestId);
    function unwrapAmount(bytes32 unwrapRequestId) external view returns (bytes32);
}

/// @title ERC7984NotePool
/// @notice Anonymous notes backed by one ERC-7984 token (https://eips.ethereum.org/EIPS/eip-7984). See
///         {IERC7984NotePool} for the note format, the spend rules and what each operation makes public.
/// @dev Deployed behind an ERC-1967 proxy. The owner upgrades it (UUPS) and can send out the surplus
///      ({recoverSurplus}).
///
///      The pool holds the backing as an ordinary holder of {asset}, so the token's own rules apply to it: pausing
///      or blocking the pool there stops every deposit and redeem.
///
///      Handles the pool keeps (its key, the outstanding total, the encrypted zero) are permitted to the pool only.
///      The only handles taken from callers are the deposit hook's amount, which only {asset} may pass, and each
///      burned quantity, which the verifier permits to the pool only after checking the evaluators' signatures.
contract ERC7984NotePool is
    IERC7984NotePool,
    Initializable,
    UUPSUpgradeable,
    Ownable2StepUpgradeable,
    ReentrancyGuardTransient
{
    using SafeERC20 for IERC20;

    /// @notice Most notes one spend takes.
    uint256 public constant MAX_NOTES_PER_CALL = 10;

    /// @custom:storage-location erc7201:bubble.storage.ERC7984NotePool
    struct ERC7984NotePoolStorage {
        IERC7984 asset;
        /// @dev The OPRF key every note is minted and burned under. Drawn per pool, so a note of one pool never
        ///      verifies in another.
        gtUint128 key;
        /// @dev Encrypted total of live notes, backed by the pool's balance in {asset}.
        gtUint256 outstanding;
        /// @dev Encrypted zero, permitted to the pool.
        gtUint256 zero;
        /// @dev Notes already spent, by y. The network keeps no record, so this is the only one.
        mapping(uint128 y => bool) spent;
        /// @dev Blocks that must follow a mint before its owner may read the note's x and y.
        uint32 noteConfirmations;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984NotePool")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_NOTE_POOL_STORAGE_LOCATION =
        0x30d39d013326cab4c8002e4abe612274f29db85d450ca53f82bc91d5b2b37000;

    /// @dev The owner sent `amount` (a handle: what the token moved) of surplus to `to`.
    event SurplusRecovered(address indexed to, bytes32 amount);

    /// @dev New notes' x and y are now released after `confirmations` blocks.
    event NoteConfirmationsUpdated(uint32 confirmations);

    /// @dev The asset cannot be the zero address.
    error ERC7984NotePoolInvalidAsset(address asset);

    /// @dev `confirmations` is below this implementation's minimum.
    error ERC7984NotePoolConfirmationsTooLow(uint32 confirmations, uint32 minimum);

    /// @dev The fewest confirmations a pool running this implementation accepts. Fixed per implementation, so each
    ///      chain's deployment sets its own and the owner cannot go below it.
    /// @custom:oz-upgrades-unsafe-allow state-variable-immutable
    uint32 private immutable _minNoteConfirmations;

    /// @param minNoteConfirmations_ The fewest blocks that must follow a mint before its owner may read the note's x
    ///        and y. Set it at least as deep as the chain can reorganise. On Arbitrum the count is in the chain's own
    ///        blocks.
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(uint32 minNoteConfirmations_) {
        _minNoteConfirmations = minNoteConfirmations_;
        _disableInitializers();
    }

    /// @notice Sets the pool's asset, owner and confirmation count, and draws the pool's OPRF key.
    /// @param asset_ The ERC-7984 token backing the notes.
    /// @param owner_ The account that may upgrade the pool, recover surplus and change the confirmation count.
    /// @param noteConfirmations_ Blocks that must follow a mint before its owner may read the note's x and y; at
    ///        least {minNoteConfirmations}.
    function initialize(IERC7984 asset_, address owner_, uint32 noteConfirmations_) public virtual initializer {
        __ERC7984NotePool_init(asset_, owner_, noteConfirmations_);
    }

    /// @dev The body of {initialize}, for a pool whose own initializer sets more (e.g. a trusted forwarder).
    function __ERC7984NotePool_init(IERC7984 asset_, address owner_, uint32 noteConfirmations_)
        internal
        onlyInitializing
    {
        if (address(asset_) == address(0)) revert ERC7984NotePoolInvalidAsset(address(0));
        __Ownable_init(owner_);

        ERC7984NotePoolStorage storage $ = _getStorage();
        $.asset = asset_;
        _setNoteConfirmations(noteConfirmations_);

        gtUint256 zero = MpcCore.setPublic256(0);
        MpcCore.permitThis(zero);
        $.zero = zero;
        $.outstanding = zero;

        gtUint128 key = MpcCore.rand128();
        MpcCore.permitThis(key);
        $.key = key;
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IERC7984NotePool
    function asset() public view virtual returns (address) {
        return address(_getStorage().asset);
    }

    /// @inheritdoc IERC7984NotePool
    function confidentialOutstanding() public view virtual returns (bytes32) {
        return bytes32(gtUint256.unwrap(_getStorage().outstanding));
    }

    /// @inheritdoc IERC7984NotePool
    function isSpent(uint128 y) public view virtual returns (bool) {
        return _getStorage().spent[y];
    }

    /// @inheritdoc IERC7984NotePool
    /// @dev The stored count, or this implementation's minimum if that is higher: an upgrade that raises the minimum
    ///      applies to the next mint without the owner setting the count again.
    function noteConfirmations() public view virtual returns (uint32) {
        uint32 confirmations = _getStorage().noteConfirmations;
        return confirmations < _minNoteConfirmations ? _minNoteConfirmations : confirmations;
    }

    /// @notice The fewest confirmations this implementation accepts. {noteConfirmations} is never below it.
    function minNoteConfirmations() public view virtual returns (uint32) {
        return _minNoteConfirmations;
    }

    /// @inheritdoc NoteToken
    /// @dev Bubble reads it to burn this pool's notes. Only the pool holds rights on the key.
    function tokenKeyHandle() public view virtual returns (uint256) {
        return gtUint128.unwrap(_getStorage().key);
    }

    // ---------------------------------------------------------------------------------------------
    // Deposits
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IERC7984Receiver
    /// @dev Only {asset} may call it. `amount` is what the token moved, which the token permitted to the pool and
    ///      to `from`. Always keeps the tokens.
    function onConfidentialTransferReceived(address, /* operator */ address from, bytes32 amount, bytes calldata data)
        external
        virtual
        nonReentrant
        returns (bytes32)
    {
        if (msg.sender != asset()) revert ERC7984NotePoolUnsupportedToken(msg.sender);
        address owner_ = _depositOwner(from, data);

        gtUint256 value = _toGtUint256(amount);
        _addOutstanding(value);
        _mintNote(owner_, value);
        emit Deposited(from, owner_, amount);

        gtBool keep = MpcCore.setPublic(true);
        MpcCore.permitTransient(keep, msg.sender);
        return bytes32(gtBool.unwrap(keep));
    }

    /// @inheritdoc IERC7984NotePool
    function wrapAndDeposit(uint256 amount, address owner_)
        external
        virtual
        nonReentrant
        returns (MintedNote memory note)
    {
        _checkNoteOwner(owner_);
        IERC7984ERC20WrapperFunctions wrapper = IERC7984ERC20WrapperFunctions(asset());
        IERC20 underlying = IERC20(wrapper.underlying());
        underlying.safeTransferFrom(_msgSender(), address(this), amount);
        underlying.forceApprove(address(wrapper), amount);
        gtUint256 minted = _toGtUint256(wrapper.wrap(address(this), amount));

        _addOutstanding(minted);
        note = _mintNote(owner_, minted);
        MpcCore.permit(minted, _msgSender());
        emit Deposited(_msgSender(), owner_, _toBytes32(minted));
    }

    // ---------------------------------------------------------------------------------------------
    // Spends
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IERC7984NotePool
    function merge(BurnedNote[] calldata notes) external virtual nonReentrant returns (MintedNote memory note) {
        gtUint256 total = _burnNotes(notes);
        note = _mintNote(_msgSender(), total);
    }

    /// @inheritdoc IERC7984NotePool
    function split(BurnedNote[] calldata notes, itUint256 calldata amount)
        external
        virtual
        nonReentrant
        returns (MintedNote memory part, MintedNote memory change)
    {
        gtUint256 asked = _validateAmount(amount);
        (gtUint256 sent, gtUint256 rest) = _take(_burnNotes(notes), asked);
        part = _mintNote(_msgSender(), sent);
        change = _mintNote(_msgSender(), rest);
    }

    /// @inheritdoc IERC7984NotePool
    function transfer(BurnedNote[] calldata notes, itUint256 calldata amount, address recipient)
        external
        virtual
        nonReentrant
        returns (bytes32 sent, MintedNote memory change)
    {
        _checkRecipient(recipient);
        gtUint256 asked = _validateAmount(amount);
        (gtUint256 value, gtUint256 rest) = _take(_burnNotes(notes), asked);
        _mintNote(recipient, value);
        MpcCore.permit(value, _msgSender());
        change = _mintNote(_msgSender(), rest);
        sent = _toBytes32(value);
    }

    /// @inheritdoc IERC7984NotePool
    function redeem(BurnedNote[] calldata notes, itUint256 calldata amount, address to)
        external
        virtual
        nonReentrant
        returns (bytes32 redeemed, MintedNote memory change)
    {
        _checkRecipient(to);
        gtUint256 asked = _validateAmount(amount);
        gtUint256 total = _burnNotes(notes);
        (gtUint256 pay,) = _take(total, asked);

        IERC7984 token = _getStorage().asset;
        MpcCore.permitTransient(pay, address(token));
        gtUint256 paid = _toGtUint256(token.confidentialTransfer(to, _toBytes32(pay)));

        change = _settleRedeem(total, paid, to);
        redeemed = _toBytes32(paid);
    }

    /// @inheritdoc IERC7984NotePool
    function redeemToUnderlying(BurnedNote[] calldata notes, itUint256 calldata amount, address to)
        external
        virtual
        nonReentrant
        returns (bytes32 unwrapRequestId, MintedNote memory change)
    {
        _checkRecipient(to);
        gtUint256 asked = _validateAmount(amount);
        gtUint256 total = _burnNotes(notes);
        (gtUint256 pay,) = _take(total, asked);

        IERC7984ERC20WrapperFunctions wrapper = IERC7984ERC20WrapperFunctions(asset());
        MpcCore.permitTransient(pay, address(wrapper));
        unwrapRequestId = wrapper.unwrap(address(this), to, _toBytes32(pay));
        gtUint256 burnt = _toGtUint256(wrapper.unwrapAmount(unwrapRequestId));

        change = _settleRedeem(total, burnt, to);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------

    /// @notice Sends the pool's balance in {asset} above the outstanding total to `to`: tokens that reached the
    ///         pool without a deposit. The notes' backing never leaves.
    function recoverSurplus(address to) external virtual onlyOwner nonReentrant returns (bytes32 recovered) {
        _checkRecipient(to);
        ERC7984NotePoolStorage storage $ = _getStorage();
        gtUint256 balance = _toGtUint256($.asset.confidentialBalanceOf(address(this)));
        if (gtUint256.unwrap(balance) == 0) balance = $.zero;

        // mux(bit, a, b) returns b when bit is true: if the balance is below the outstanding total, send nothing.
        (gtBool short, gtUint256 above) = MpcCore.checkedSubWithOverflowBit(balance, $.outstanding);
        gtUint256 surplus = MpcCore.mux(short, above, $.zero);

        MpcCore.permitTransient(surplus, address($.asset));
        gtUint256 moved = _toGtUint256($.asset.confidentialTransfer(to, _toBytes32(surplus)));
        MpcCore.permit(moved, _msgSender());
        recovered = _toBytes32(moved);
        emit SurplusRecovered(to, recovered);
    }

    /// @notice Sets how many blocks must follow a mint before its owner may read new notes' x and y; at least
    ///         {minNoteConfirmations}.
    function setNoteConfirmations(uint32 confirmations) external virtual onlyOwner {
        _setNoteConfirmations(confirmations);
    }

    /// @dev Only the owner may upgrade.
    function _authorizeUpgrade(address) internal virtual override onlyOwner {}

    // ---------------------------------------------------------------------------------------------
    // Internal: notes
    // ---------------------------------------------------------------------------------------------

    /// @dev Spends `notes`, burned off-chain for the caller, and returns their total. Each note's y is marked spent
    ///      before its burn is verified, so a note spent before, or twice in this call, reverts. The verifier checks
    ///      the evaluators' signatures for this pool, this key and the caller as the user, and permits the burned
    ///      quantity to the pool. The total cannot overflow: the notes are distinct live notes, so their sum is at
    ///      most the outstanding total, which cannot overflow ({_addOutstanding}).
    function _burnNotes(BurnedNote[] calldata notes) internal virtual returns (gtUint256 total) {
        uint256 count = notes.length;
        if (count == 0 || count > MAX_NOTES_PER_CALL) revert ERC7984NotePoolInvalidNoteCount(count);

        ERC7984NotePoolStorage storage $ = _getStorage();
        address user = _msgSender();
        total = $.zero;
        for (uint256 i = 0; i < count; ++i) {
            BurnedNote calldata note = notes[i];
            if ($.spent[note.y]) revert ERC7984NotePoolNoteAlreadySpent(note.y);
            $.spent[note.y] = true;
            gtUint256 burned = MpcCore.verifyNote($.key, note.y, uint256(note.qBurned), user, note.signatures);
            total = MpcCore.add(total, burned);
            emit NoteSpent(user, note.y);
        }
    }

    /// @dev Mints a note of `q` to `owner_`. The owner may read q at once, and x and y once {noteConfirmations}
    ///      blocks have followed, so the note cannot be spent before then.
    function _mintNote(address owner_, gtUint256 q) internal virtual returns (MintedNote memory note) {
        ERC7984NotePoolStorage storage $ = _getStorage();
        (gtUint128 x, gtUint128 y) = MpcCore.oprfMint($.key, q);
        uint32 confirmations = noteConfirmations();
        MpcCore.permit(x, owner_, confirmations);
        MpcCore.permit(y, owner_, confirmations);
        MpcCore.permit(q, owner_);
        note = MintedNote({x: bytes32(gtUint128.unwrap(x)), y: bytes32(gtUint128.unwrap(y)), q: _toBytes32(q)});
        emit NoteMinted(owner_, note.x, note.y, note.q);
    }

    /// @dev Splits `amount` off `total`: all of it if `total` covers it, otherwise nothing, and the rest.
    function _take(gtUint256 total, gtUint256 amount) internal virtual returns (gtUint256 taken, gtUint256 rest) {
        gtUint256 zero = _getStorage().zero;
        // The overflow bit is true when `amount` exceeds `total`; mux(bit, a, b) then returns b.
        (gtBool short, gtUint256 difference) = MpcCore.checkedSubWithOverflowBit(total, amount);
        taken = MpcCore.mux(short, amount, zero);
        rest = MpcCore.mux(short, difference, total);
    }

    /// @dev Adds a deposit to the outstanding total. Cannot overflow: the total is what the token moved into the
    ///      pool and the pool has not paid out, and every amount the token moves is bounded by its supply, far below
    ///      2^256.
    function _addOutstanding(gtUint256 amount) internal virtual {
        _setOutstanding(MpcCore.add(_getStorage().outstanding, amount));
    }

    /// @dev After a redeem paid `paid` out of the notes' `total`: lowers the outstanding total, mints the rest back
    ///      to the caller, and lets the caller read what was paid.
    function _settleRedeem(gtUint256 total, gtUint256 paid, address to)
        internal
        virtual
        returns (MintedNote memory change)
    {
        _setOutstanding(MpcCore.sub(_getStorage().outstanding, paid));
        address user = _msgSender();
        MpcCore.permit(paid, user);
        emit Redeemed(user, to, _toBytes32(paid));
        change = _mintNote(user, MpcCore.sub(total, paid));
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: checks and helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev The note owner a deposit names: `from` when `data` is empty, otherwise `abi.encode(owner)`.
    function _depositOwner(address from, bytes calldata data) internal view virtual returns (address owner_) {
        if (data.length == 0) {
            owner_ = from;
        } else if (data.length == 32) {
            owner_ = abi.decode(data, (address));
        } else {
            revert ERC7984NotePoolInvalidDepositData();
        }
        _checkNoteOwner(owner_);
    }

    function _validateAmount(itUint256 calldata amount) internal virtual returns (gtUint256) {
        _requireInputOwner(amount.userAddress, _msgSender());
        return MpcCore.validateCiphertext(amount);
    }

    function _requireInputOwner(address inputOwner, address user) internal pure virtual {
        if (inputOwner != user) revert ERC7984NotePoolUnauthorizedInputOwner(inputOwner, user);
    }

    /// @dev A note owner cannot be the zero address (lost), the pool or its asset: neither contract can ever spend
    ///      a note.
    function _checkNoteOwner(address owner_) internal view virtual {
        if (owner_ == address(0) || owner_ == address(this) || owner_ == asset()) {
            revert ERC7984NotePoolInvalidOwner(owner_);
        }
    }

    /// @dev A recipient cannot be the zero address, the pool, whose balance is the notes' backing, or its asset,
    ///      which would hold the payout with no way to send it on.
    function _checkRecipient(address recipient) internal view virtual {
        if (recipient == address(0) || recipient == address(this) || recipient == asset()) {
            revert ERC7984NotePoolInvalidRecipient(recipient);
        }
    }

    function _setNoteConfirmations(uint32 confirmations) internal virtual {
        if (confirmations < _minNoteConfirmations) {
            revert ERC7984NotePoolConfirmationsTooLow(confirmations, _minNoteConfirmations);
        }
        _getStorage().noteConfirmations = confirmations;
        emit NoteConfirmationsUpdated(confirmations);
    }

    function _setOutstanding(gtUint256 outstanding) private {
        _getStorage().outstanding = outstanding;
        MpcCore.permitThis(outstanding);
    }

    /// @dev Encrypted total of live notes, permitted to the pool only.
    function _outstanding() internal view returns (gtUint256) {
        return _getStorage().outstanding;
    }

    function _toBytes32(gtUint256 handle) internal pure returns (bytes32) {
        return bytes32(gtUint256.unwrap(handle));
    }

    function _toGtUint256(bytes32 pointer) internal pure returns (gtUint256) {
        return gtUint256.wrap(uint256(pointer));
    }

    function _getStorage() private pure returns (ERC7984NotePoolStorage storage $) {
        assembly {
            $.slot := ERC7984_NOTE_POOL_STORAGE_LOCATION
        }
    }
}
