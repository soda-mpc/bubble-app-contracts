// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC7984Receiver} from "./IERC7984Receiver.sol";

/// @title IERC7984NotePool
/// @notice A pool of anonymous notes backed by one ERC-7984 token (https://eips.ethereum.org/EIPS/eip-7984), its
///         {asset}. Depositing moves the token into the pool and mints a note for it. Notes move inside the pool
///         without calling the token. Redeeming a note pays out of the pool's balance.
/// @dev Notes
///      A note is an OPRF output (x, y) over its amount q under the pool's key: `y = CBC-MAC(key, x|q)`. Whoever
///      knows a note's x, q and y can spend it: notes are bearer instruments. Each pool draws its own key, so a
///      note of one pool never verifies in another, and every note that verifies here is of {asset}.
///
///      Minting
///      The pool mints a note to an owner. q is permitted to the owner at once; x and y only after
///      {noteConfirmations} blocks, so a note cannot be read, nor spent, until that many blocks follow its mint.
///      {NoteMinted} carries the three handles; the owner decrypts them and keeps x, q and y.
///
///      Spending
///      A spend takes two steps.
///      1. Off-chain, for each note: the spender sends Bubble a BurnNote request naming this pool as the token and
///         itself as the user, signed with its key. Bubble checks the note under {tokenKeyHandle} and returns the
///         handle of the burned quantity and the evaluators' signatures ({BurnedNote}). A note that does not
///         verify is refused there and nothing is signed.
///      2. On-chain: the spender calls a spend function with the burned notes. The pool refuses a note it has spent
///         ({isSpent}), records its y as spent, and has the signatures verified with the caller as the user. A burn
///         signed for another user does not verify, so only the spender can use it. The signatures stay valid
///         until a spend that uses them succeeds: a spend that reverts, or that a reorg drops, can be sent again.
///      The amount a spend asks for is an encrypted input that must belong to the caller. If the notes do not cover
///      the `amount` asked for (in {split}, {transfer} and the redeems), nothing is sent and the change note holds
///      everything.
///
///      Outstanding total and backing
///      The pool keeps the encrypted total of its live notes ({confidentialOutstanding}). Deposits add to it and
///      redeems subtract what was paid; spends inside the pool leave it unchanged. Anything the pool holds above it
///      (tokens sent without a deposit) is surplus.
///      The pool's balance in {asset} backs the outstanding total, subject to the token's own rules.
///
///      Owners and recipients
///      Spending takes a BurnNote request the owner signs with its key (Bubble checks it by ECDSA). The owner of a
///      note must be an EOA. Name an EOA as a deposit's owner and as a {transfer}'s recipient.
///
///      Reorgs
///      The pool keeps the spent set itself, so a reorg rolls a spend and its `spent[y]` back together, and the
///      signed burns can be sent again. A note's x and y are released only after {noteConfirmations} blocks, which
///      should be at least as deep as the chain can reorganise.
///
///      Privacy: what is public
///      - a deposit: the depositor and the owner; {wrapAndDeposit} also the amount;
///      - a spend: the spender and each note's y;
///      - {transfer}: the recipient too (the amount is not public);
///      - a redeem: the recipient; {redeemToUnderlying} also the amount, when the wrapper settles it.
///      To pay anonymously, the sender hands a note to a fresh EOA of its own, which makes the {transfer}. The
///      transaction names whoever pays its gas, so that must be a relayer or an account unrelated to the sender.
interface IERC7984NotePool is IERC7984Receiver, NoteToken {
    /// @notice A note burned off-chain by Bubble, ready to spend.
    /// @param y The note's y, in the clear.
    /// @param qBurned Handle of the burned quantity (a `gtUint256`), as BurnNote returned it.
    /// @param signatures The evaluators' signatures over the burn, as BurnNote returned them.
    struct BurnedNote {
        uint128 y;
        bytes32 qBurned;
        bytes[] signatures;
    }

    /// @notice Handles of a note the pool minted: x and y (`gtUint128`) and q (`gtUint256`).
    struct MintedNote {
        bytes32 x;
        bytes32 y;
        bytes32 q;
    }

    /// @dev `from` deposited `amount`, and the note was minted to `owner`. `amount` is a handle to what the pool
    ///      received, which `from` may decrypt.
    event Deposited(address indexed from, address indexed owner, bytes32 amount);

    /// @dev A note was minted to `owner`. `q` is its amount.
    event NoteMinted(address indexed owner, bytes32 x, bytes32 y, bytes32 q);

    /// @dev `user` spent the note `y`.
    event NoteSpent(address indexed user, uint128 indexed y);

    /// @dev `user` redeemed `amount` (a handle: what the token actually paid) from notes, paid to `to`.
    event Redeemed(address indexed user, address indexed to, bytes32 amount);

    /// @dev Only {asset} can deposit; `token` called the deposit hook.
    error ERC7984NotePoolUnsupportedToken(address token);

    /// @dev The note `y` was spent already, or appears twice in one call.
    error ERC7984NotePoolNoteAlreadySpent(uint128 y);

    /// @dev A spend was called with no notes, or with more than the pool takes in one call.
    error ERC7984NotePoolInvalidNoteCount(uint256 count);

    /// @dev `owner` cannot own a note (the zero address, the pool or its asset).
    error ERC7984NotePoolInvalidOwner(address owner);

    /// @dev `recipient` cannot receive (the zero address, the pool or its asset).
    error ERC7984NotePoolInvalidRecipient(address recipient);

    /// @dev An encrypted input belongs to `owner`, not to the caller.
    error ERC7984NotePoolUnauthorizedInputOwner(address owner, address caller);

    /// @dev The deposit's `data` is neither empty nor an encoded address.
    error ERC7984NotePoolInvalidDepositData();

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice The ERC-7984 token the pool's notes are backed by.
    function asset() external view returns (address);

    /// @notice Handle (`gtUint256`) of the total of live notes. Only the pool holds rights on it.
    function confidentialOutstanding() external view returns (bytes32);

    /// @notice Whether the note `y` has been spent.
    function isSpent(uint128 y) external view returns (bool);

    /// @notice How many blocks must follow a mint before the owner may read the note's x and y.
    function noteConfirmations() external view returns (uint32);

    // ---------------------------------------------------------------------------------------------
    // Deposits
    //
    // From a confidential balance (the amount stays encrypted): call {asset}'s own
    // `confidentialTransferAndCall(pool, amount, data, callData)`, with the encrypted input built for the token.
    // The token moves the amount to the pool and calls {IERC7984Receiver-onConfidentialTransferReceived}, which
    // mints a note of the amount received. `callData` is empty (the owner is `from`) or `abi.encode(owner)`.
    //
    // From clear ERC-20 (the amount is public): {wrapAndDeposit}.
    // ---------------------------------------------------------------------------------------------

    /// @notice Wraps `amount` of {asset}'s underlying into the pool (when {asset} is an ERC-20 wrapper), and mints
    ///         a note for it to `owner`.
    /// @dev Pulls the underlying from the caller, who must have approved the pool. The amount is public, as in
    ///      any wrap. To deposit from a confidential balance, use the token's `confidentialTransferAndCall`.
    ///      The pool wraps as itself; the underlying's own rules apply to the caller, on the pull.
    function wrapAndDeposit(uint256 amount, address owner) external returns (MintedNote memory note);

    // ---------------------------------------------------------------------------------------------
    // Spends. Every note must be burned for the caller (see the contract notes).
    // ---------------------------------------------------------------------------------------------

    /// @notice Spends `notes` and mints one note holding their total to the caller.
    /// @dev Merging a single note refreshes it: a note received off-chain becomes one only the caller knows.
    function merge(BurnedNote[] calldata notes) external returns (MintedNote memory note);

    /// @notice Spends `notes` and mints two notes to the caller: one of `amount`, one of the change.
    function split(BurnedNote[] calldata notes, itUint256 calldata amount)
        external
        returns (MintedNote memory part, MintedNote memory change);

    /// @notice Spends `notes`, mints a note of `amount` to `recipient` and one of the change to the caller.
    /// @dev For an anonymous payment, call it from a fresh EOA. `recipient` must be an EOA (see the contract notes).
    /// @return sent Handle of the amount sent, which the caller may decrypt.
    function transfer(BurnedNote[] calldata notes, itUint256 calldata amount, address recipient)
        external
        returns (bytes32 sent, MintedNote memory change);

    /// @notice Spends `notes`, pays `amount` of {asset} to `to`'s balance, and mints the change to the caller.
    /// @dev The change is the notes' total minus what the token actually paid.
    /// @return redeemed Handle of the amount paid, which the caller may decrypt.
    function redeem(BurnedNote[] calldata notes, itUint256 calldata amount, address to)
        external
        returns (bytes32 redeemed, MintedNote memory change);

    /// @notice Spends `notes`, unwraps `amount` of {asset} (an ERC-20 wrapper) to `to` in the underlying, and mints
    ///         the change to the caller.
    /// @dev The change is the notes' total minus what the wrapper burned for the unwrap. The underlying is paid
    ///      when the wrapper finalizes the unwrap request.
    function redeemToUnderlying(BurnedNote[] calldata notes, itUint256 calldata amount, address to)
        external
        returns (bytes32 unwrapRequestId, MintedNote memory change);
}
