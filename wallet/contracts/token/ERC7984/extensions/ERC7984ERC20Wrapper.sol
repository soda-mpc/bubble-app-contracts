// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC1363Receiver} from "@openzeppelin/contracts/interfaces/IERC1363Receiver.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ERC7984} from "../ERC7984.sol";
import {MpcDecryptionRequests} from "../../../utils/MpcDecryptionRequests.sol";

/// @title ERC7984ERC20Wrapper
/// @notice Wraps an ERC-20 into this confidential token 1:1, and unwraps it back.
/// @dev An ERC-7984 (https://eips.ethereum.org/EIPS/eip-7984) wrapper of an ERC-20:
///      - 256-bit amounts, so no conversion rate: `decimals()` is the underlying's and 1 underlying unit is
///        1 confidential unit. Nothing is rounded.
///      - Wrapping is public: the amount is in the underlying transfer anyway. It mints to any recipient.
///      - Unwrapping is asynchronous. {unwrap} burns up to the requested amount right away (zero if the balance
///        does not cover it) and asks the MPC network to decrypt what was burnt. The network calls
///        {finalizeUnwrap}, which pays that much underlying to the recipient. The unwrapped amount is public
///        from then on.
///      - A payout that fails or is held (a blocklisted recipient, a paused underlying, an extension's hold) is parked
///        per request, and the callback does not revert. The parked request keeps its holder and recipient.
///        {claimUnwrapped} retries it to the same recipient and anyone may call it. Parking never redirects funds, so
///        it cannot route around an underlying blocklist; only an extension built on {_removeParkedUnwrap} (e.g.
///        recovery of a blocked account's funds) can.
///
///      Backing: the underlying held is always at least the confidential supply plus parked payouts. Pending
///      unwraps were burnt already, so until finalized they add to the surplus.
///
///      Fee-on-transfer and rebasing tokens must not be used as the underlying. The extension adds no admin
///      power over the underlying.
///
///      Minting on wrap goes through the restricted {_update}, so a restriction extension (pause, denylist) applies
///      to wraps. Such an override must revert, never move zero.
///
///      An unwrap request stays pending until its signed MPC callback, which anyone may submit.
abstract contract ERC7984ERC20Wrapper is ERC7984, MpcDecryptionRequests, ReentrancyGuardTransient, IERC1363Receiver {
    using SafeERC20 for IERC20;

    /// @dev `requester` (the recipient) is cleared once the request settles; `holder` and `amount` (the burnt
    ///      handle) are kept.
    struct UnwrapRequest {
        address requester;
        address holder;
        gtUint256 amount;
    }

    /// @dev An unwrap payout that was not paid at settlement. `holder` is the account the amount was burnt from.
    struct ParkedUnwrap {
        address holder;
        address receiver;
        uint256 amount;
    }

    /// @custom:storage-location erc7201:bubble.storage.ERC7984ERC20Wrapper
    struct ERC7984ERC20WrapperStorage {
        IERC20 underlying;
        uint8 decimals;
        mapping(bytes32 unwrapRequestId => UnwrapRequest) unwrapRequests;
        mapping(bytes32 unwrapRequestId => ParkedUnwrap) parked;
        uint256 parkedTotal;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984ERC20Wrapper")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_ERC20_WRAPPER_STORAGE_LOCATION =
        0xed4c22a36da7351966aa9eab996937ad83f793609963b015155301cd4d2ab000;

    /// @dev `amount` underlying was wrapped for `to`. `encryptedAmount` is the minted handle.
    event Wrap(address indexed to, uint256 amount, bytes32 encryptedAmount);

    /// @dev An unwrap paying `receiver` was requested. `amount` is the burnt handle; it is paid on finalize.
    event UnwrapRequested(address indexed receiver, bytes32 indexed unwrapRequestId, bytes32 amount);

    /// @dev Unwrap `unwrapRequestId` settled: `cleartextAmount` underlying was paid to `receiver` (zero if nothing
    ///      was burnt).
    event UnwrapFinalized(
        address indexed receiver,
        bytes32 indexed unwrapRequestId,
        bytes32 encryptedAmount,
        uint256 cleartextAmount
    );

    /// @dev Unwrap `unwrapRequestId` of `holder` was not paid to `receiver` at settlement (held or failed), so
    ///      `amount` was parked for {claimUnwrapped}.
    event UnwrapParked(
        address indexed receiver,
        bytes32 indexed unwrapRequestId,
        address indexed holder,
        uint256 amount
    );

    /// @dev Parked unwrap `unwrapRequestId` was paid to `receiver`.
    event UnwrapClaimed(address indexed receiver, bytes32 indexed unwrapRequestId, uint256 amount);

    /// @dev The underlying cannot be the zero address.
    error ERC7984ERC20WrapperInvalidUnderlying(address underlying);

    /// @dev Wrapping zero is not allowed.
    error ERC7984ERC20WrapperZeroAmount();

    /// @dev The wrapper received `received` instead of `expected`: fee-on-transfer underlyings are not supported.
    error ERC7984ERC20WrapperFeeOnTransfer(uint256 expected, uint256 received);

    /// @dev Only the underlying may call {onTransferReceived}.
    error ERC7984ERC20WrapperUnauthorizedCaller(address caller);

    /// @dev The ERC-1363 `data` is not empty or a 20-byte address.
    error ERC7984ERC20WrapperInvalidRecipientEncoding(uint256 length);

    /// @dev `unwrapRequestId` has no parked payout (unknown, paid, or claimed already).
    error ERC7984ERC20WrapperNothingToClaim(bytes32 unwrapRequestId);

    /// @dev Parked unwrap `unwrapRequestId` is held for now (see {_isUnwrapPayoutAllowed}).
    error ERC7984ERC20WrapperPayoutHeld(bytes32 unwrapRequestId);

    function __ERC7984ERC20Wrapper_init(IERC20 underlying_) internal onlyInitializing {
        __ERC7984ERC20Wrapper_init_unchained(underlying_);
    }

    function __ERC7984ERC20Wrapper_init_unchained(IERC20 underlying_) internal onlyInitializing {
        if (address(underlying_) == address(0)) revert ERC7984ERC20WrapperInvalidUnderlying(address(0));
        ERC7984ERC20WrapperStorage storage $ = _getERC7984ERC20WrapperStorage();
        $.underlying = underlying_;
        $.decimals = _tryGetUnderlyingDecimals(underlying_);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice The wrapped ERC-20.
    function underlying() public view virtual returns (address) {
        return address(_getERC7984ERC20WrapperStorage().underlying);
    }

    /// @inheritdoc ERC7984
    /// @dev The underlying's decimals (18 if it does not report any), since wrapping is 1:1.
    function decimals() public view virtual override returns (uint8) {
        return _getERC7984ERC20WrapperStorage().decimals;
    }

    /// @notice Underlying units per confidential unit. Always 1: amounts are 256-bit, so nothing is scaled.
    function rate() public pure returns (uint256) {
        return 1;
    }

    /// @notice Recipient of a pending unwrap, or zero if `unwrapRequestId` is unknown or settled.
    function unwrapRequester(bytes32 unwrapRequestId) public view virtual returns (address) {
        return _getERC7984ERC20WrapperStorage().unwrapRequests[unwrapRequestId].requester;
    }

    /// @notice Account the unwrap `unwrapRequestId` burnt from, or zero if unknown. Kept after settling.
    function unwrapHolder(bytes32 unwrapRequestId) public view virtual returns (address) {
        return _getERC7984ERC20WrapperStorage().unwrapRequests[unwrapRequestId].holder;
    }

    /// @notice Handle to the amount burnt by unwrap `unwrapRequestId`, or zero if unknown. Kept after settling.
    function unwrapAmount(bytes32 unwrapRequestId) public view virtual returns (bytes32) {
        return _toBytes32(_getERC7984ERC20WrapperStorage().unwrapRequests[unwrapRequestId].amount);
    }

    /// @notice The parked payout of unwrap `unwrapRequestId`; all zero if there is none.
    function parkedUnwrap(bytes32 unwrapRequestId)
        public
        view
        virtual
        returns (address holder, address receiver, uint256 amount)
    {
        ParkedUnwrap storage p = _getERC7984ERC20WrapperStorage().parked[unwrapRequestId];
        return (p.holder, p.receiver, p.amount);
    }

    /// @notice Sum of all parked underlying. The wrapper never holds less underlying than this plus the supply.
    function totalParkedUnwrap() public view virtual returns (uint256) {
        return _getERC7984ERC20WrapperStorage().parkedTotal;
    }

    /// @notice Public upper bound on the confidential supply: the underlying held, minus parked payouts.
    /// @dev It also counts unwraps that are burnt but not yet settled, and underlying sent to this contract
    ///      directly, so it is never below {confidentialTotalSupply}. Amounts are 256-bit, so there is no overflow
    ///      guard.
    function inferredTotalSupply() public view virtual returns (uint256) {
        ERC7984ERC20WrapperStorage storage $ = _getERC7984ERC20WrapperStorage();
        uint256 held = $.underlying.balanceOf(address(this));
        return held > $.parkedTotal ? held - $.parkedTotal : 0;
    }

    /// @inheritdoc ERC7984
    function supportsInterface(bytes4 interfaceId) public view virtual override returns (bool) {
        return interfaceId == type(IERC1363Receiver).interfaceId || super.supportsInterface(interfaceId);
    }

    // ---------------------------------------------------------------------------------------------
    // Wrap
    // ---------------------------------------------------------------------------------------------

    /// @notice Pulls `amount` underlying from the caller and mints the same confidential amount to `to`.
    /// @dev Runs {_wrapFrom}, as {wrapWithPermit} does: override that to change both.
    /// @return Handle to the minted amount. The caller gets transient rights on it, `to` permanent ones.
    function wrap(address to, uint256 amount) public virtual nonReentrant returns (bytes32) {
        return _wrapFrom(_msgSender(), to, amount);
    }

    /// @notice {wrap} with an EIP-2612 permit for the pull, so wrapping needs no separate `approve`. On a token
    ///         with `ERC7984Gasless`, a relayer can submit it, so a holder with no gas can wrap.
    /// @dev The permit's owner is always the caller, never a parameter: permits are public once submitted, and an
    ///      owner parameter would let anyone use one to wrap the owner's underlying to a recipient of their choice.
    ///
    ///      The permit is submitted only when the caller's allowance does not cover `amount` already. So it never
    ///      replaces a larger standing approval, and a permit someone submitted first from the mempool (which uses up
    ///      its nonce but sets the allowance) is skipped instead of failing. Otherwise a permit that fails reverts the
    ///      wrap with its own error, such as an expired deadline or a signature that is not the caller's.
    ///
    ///      The pull is the real check, and it is always from the caller: it reverts unless the caller's allowance
    ///      covers `amount`. So a "phantom permit", which returns without setting anything (an underlying with no
    ///      `permit` whose fallback accepts the call, like WETH9 on Ethereum), cannot wrap anyone's underlying: the
    ///      wrap then works only on an allowance the caller gave before.
    /// @param to Recipient of the minted confidential amount.
    /// @param amount Underlying to pull from the caller, and the value the permit is checked with: the permit must
    ///        be signed for exactly `amount`. One signed for any other value fails, unless the caller's allowance
    ///        already covers `amount` and the permit is skipped.
    /// @param deadline Deadline of the caller's permit for this wrapper.
    /// @param v Signature `v` of the permit.
    /// @param r Signature `r` of the permit.
    /// @param s Signature `s` of the permit.
    /// @return Handle to the minted amount. The caller gets transient rights on it, `to` permanent ones.
    function wrapWithPermit(address to, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        public
        virtual
        nonReentrant
        returns (bytes32)
    {
        address holder = _msgSender();
        IERC20 token = _getERC7984ERC20WrapperStorage().underlying; // the token {_wrapFrom} pulls
        if (token.allowance(holder, address(this)) < amount) {
            IERC20Permit(address(token)).permit(holder, address(this), amount, deadline, v, r, s);
        }
        return _wrapFrom(holder, to, amount);
    }

    /// @notice ERC-1363 hook: wraps underlying sent with `transferAndCall`. `data` is empty (wrap for `from`) or
    ///         the 20-byte recipient address.
    /// @dev Fee-on-transfer underlyings are not supported (see the contract notes).
    function onTransferReceived(address, address from, uint256 amount, bytes calldata data)
        public
        virtual
        nonReentrant
        returns (bytes4)
    {
        if (msg.sender != underlying()) revert ERC7984ERC20WrapperUnauthorizedCaller(msg.sender);
        if (amount == 0) revert ERC7984ERC20WrapperZeroAmount();
        _wrapTo(_wrapRecipient(from, data), amount);
        return IERC1363Receiver.onTransferReceived.selector;
    }

    // ---------------------------------------------------------------------------------------------
    // Unwrap
    // ---------------------------------------------------------------------------------------------

    /// @notice Burns up to the handle `amount` from `from` and requests payment of what was burnt to `to`.
    /// @dev The caller must be `from` or its operator, and hold rights on `amount`. This contract needs rights on
    ///      it too (see {ERC7984-_update}).
    /// @return unwrapRequestId Never zero. Settled by {finalizeUnwrap}.
    function unwrap(address from, address to, bytes32 amount) public virtual returns (bytes32 unwrapRequestId) {
        return _unwrap(from, to, _requireSenderPermitted(amount));
    }

    /// @notice {unwrap} with an encrypted input (`amount`, `data`) owned by the caller.
    function unwrap(address from, address to, bytes32 amount, bytes calldata data)
        public
        virtual
        returns (bytes32 unwrapRequestId)
    {
        return _unwrap(from, to, _validateEncryptedInput(amount, data));
    }

    /// @notice MPC callback for an unwrap: pays the decrypted burnt amount to the recipient, or parks it.
    /// @dev The MPC network calls it with the decryption id, which is the unwrap request id as a `uint256`.
    ///      Anyone may submit it; the MPC signatures are what authorize it. Each request settles once.
    function finalizeUnwrap(uint256 requestId, bytes[] calldata outputs, bytes[] calldata signatures)
        public
        virtual
        nonReentrant
    {
        _consumeDecryption(requestId, this.finalizeUnwrap.selector, outputs, signatures);

        ERC7984ERC20WrapperStorage storage $ = _getERC7984ERC20WrapperStorage();
        bytes32 unwrapRequestId = bytes32(requestId);
        UnwrapRequest storage request = $.unwrapRequests[unwrapRequestId];
        address to = request.requester;
        address holder = request.holder;
        bytes32 burnt = _toBytes32(request.amount);
        delete request.requester;
        uint256 amount = abi.decode(outputs[0], (uint256));

        // A held payout (see {_isUnwrapPayoutAllowed}) is parked like a failed one; the callback does not revert.
        if (amount != 0 && (!_isUnwrapPayoutAllowed(holder, to) || !$.underlying.trySafeTransfer(to, amount))) {
            $.parked[unwrapRequestId] = ParkedUnwrap({holder: holder, receiver: to, amount: amount});
            $.parkedTotal += amount;
            emit UnwrapParked(to, unwrapRequestId, holder, amount);
            return;
        }
        emit UnwrapFinalized(to, unwrapRequestId, burnt, amount);
    }

    /// @notice Pays the parked payout of unwrap `unwrapRequestId` to its recipient. Anyone may call it; funds only
    ///         go to the recipient recorded at unwrap time.
    /// @dev Reverts while {_isUnwrapPayoutAllowed} holds it (e.g. while paused, or the holder or recipient is
    ///      blocked), or if the underlying transfer fails.
    function claimUnwrapped(bytes32 unwrapRequestId) public virtual nonReentrant {
        ParkedUnwrap memory p = _getERC7984ERC20WrapperStorage().parked[unwrapRequestId];
        if (p.amount == 0) revert ERC7984ERC20WrapperNothingToClaim(unwrapRequestId);
        if (!_isUnwrapPayoutAllowed(p.holder, p.receiver)) revert ERC7984ERC20WrapperPayoutHeld(unwrapRequestId);
        _removeParkedUnwrap(unwrapRequestId);
        _getERC7984ERC20WrapperStorage().underlying.safeTransfer(p.receiver, p.amount);
        emit UnwrapClaimed(p.receiver, unwrapRequestId, p.amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    /// @dev Whether the payout of an unwrap burnt from `holder` may go to `receiver` now. Extensions return false to
    ///      hold it (pause, denylist): {finalizeUnwrap} then parks the amount instead of paying, and
    ///      {claimUnwrapped} reverts until this returns true again. Must not revert: it runs in the MPC callback.
    function _isUnwrapPayoutAllowed(address, /* holder */ address /* receiver */ )
        internal
        view
        virtual
        returns (bool)
    {
        return true;
    }

    /// @dev Deletes parked unwrap `unwrapRequestId` and returns it; the underlying stays in the wrapper and the
    ///      caller decides where it goes. Reverts if there is none. For extensions such as recovery.
    function _removeParkedUnwrap(bytes32 unwrapRequestId) internal virtual returns (ParkedUnwrap memory p) {
        ERC7984ERC20WrapperStorage storage $ = _getERC7984ERC20WrapperStorage();
        p = $.parked[unwrapRequestId];
        if (p.amount == 0) revert ERC7984ERC20WrapperNothingToClaim(unwrapRequestId);
        delete $.parked[unwrapRequestId];
        $.parkedTotal -= p.amount;
    }

    /// @dev Pulls `amount` underlying from `holder`, who must have allowed it, and mints it to `to`. `holder` gets
    ///      transient rights on the minted handle. Reverts on a fee-on-transfer underlying. Both {wrap} and
    ///      {wrapWithPermit} run it, so an extension that adds a check before the pull overrides this, not {wrap}.
    function _wrapFrom(address holder, address to, uint256 amount) internal virtual returns (bytes32) {
        if (amount == 0) revert ERC7984ERC20WrapperZeroAmount();
        IERC20 token = _getERC7984ERC20WrapperStorage().underlying;
        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(holder, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert ERC7984ERC20WrapperFeeOnTransfer(amount, received);

        gtUint256 minted = _wrapTo(to, amount);
        MpcCore.permitTransient(minted, holder);
        return _toBytes32(minted);
    }

    /// @dev Mints `amount` to `to` for underlying already held. Cannot overflow: the 256-bit supply is bounded by
    ///      the underlying's own supply. Restrictions apply (see the contract notes), so they must revert.
    function _wrapTo(address to, uint256 amount) internal virtual returns (gtUint256 minted) {
        minted = _mint(to, MpcCore.setPublic256(amount));
        emit Wrap(to, amount, _toBytes32(minted));
    }

    /// @dev Burns up to `amount` from `from` and requests its decryption for payment to `to`. Rejects this wrapper
    ///      as `to`: the payout would stay here as underlying that backs no supply, and no function could move it.
    function _unwrap(address from, address to, gtUint256 amount)
        internal
        virtual
        returns (bytes32 unwrapRequestId)
    {
        if (to == address(0)) revert ERC7984InvalidReceiver(address(0));
        if (to == address(this)) revert ERC7984InvalidReceiver(address(this));
        if (!isOperator(from, _msgSender())) revert ERC7984UnauthorizedSpender(from, _msgSender());

        gtUint256 burnt = _burn(from, amount);
        MpcCore.permitTransient(burnt, _msgSender());

        uint256[] memory handles = new uint256[](1);
        handles[0] = gtUint256.unwrap(burnt);
        unwrapRequestId = bytes32(_requestDecryption(handles, this.finalizeUnwrap.selector));
        _getERC7984ERC20WrapperStorage().unwrapRequests[unwrapRequestId] =
            UnwrapRequest({requester: to, holder: from, amount: burnt});

        emit UnwrapRequested(to, unwrapRequestId, _toBytes32(burnt));
    }

    /// @dev ERC-1363 `data`: empty means `from`, 20 bytes is the recipient. A 32-byte `abi.encode(to)` is
    ///      rejected rather than misread.
    function _wrapRecipient(address from, bytes calldata data) internal pure virtual returns (address) {
        if (data.length == 0) return from;
        if (data.length == 20) return address(bytes20(data));
        revert ERC7984ERC20WrapperInvalidRecipientEncoding(data.length);
    }

    function _tryGetUnderlyingDecimals(IERC20 underlying_) private view returns (uint8) {
        (bool success, bytes memory encoded) =
            address(underlying_).staticcall(abi.encodeCall(IERC20Metadata.decimals, ()));
        if (success && encoded.length == 32) {
            uint256 value = abi.decode(encoded, (uint256));
            if (value <= type(uint8).max) return uint8(value);
        }
        return 18;
    }

    function _getERC7984ERC20WrapperStorage() private pure returns (ERC7984ERC20WrapperStorage storage $) {
        assembly {
            $.slot := ERC7984_ERC20_WRAPPER_STORAGE_LOCATION
        }
    }
}
