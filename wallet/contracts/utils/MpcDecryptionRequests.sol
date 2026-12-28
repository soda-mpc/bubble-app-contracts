// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {GCDecryptionVerifier} from "@sodalabs/bubble-core-contracts/contracts/bubble/MpcInterface.sol";
import {BubbleAddresses} from "@sodalabs/bubble-core-contracts/contracts/bubble/BubbleAddresses.sol";

/// @title MpcDecryptionRequests
/// @notice Asynchronous MPC decryption with one-shot callbacks, in ERC-7201 storage.
/// @dev Same flow as bubble-core's `DecryptionCaller`, whose state sits in fixed slots 0 and 1 and so does not
///      compose with namespaced, proxy-ready mixins. Here:
///      - {_requestDecryption} records the handles and asks the MPC network to decrypt them. The network later
///        calls `callbackSelector(uint256 requestId, bytes[] outputs, bytes[] signatures)` on this contract.
///      - The callback must call {_consumeDecryption} first, naming itself. It checks that the request was made for
///        that callback and the MPC signatures against the recorded handles, then deletes the request, so a
///        callback cannot be replayed. Anyone may submit a valid callback.
///      - Each request id is bound to the callback it was made for, so when several extensions share the ids, a
///        disclosure request settles only as a disclosure and an unwrap request only as an unwrap.
///      - The MPC signatures cover the handles and the outputs. The contract and the request are bound by looking up
///        the handles recorded here for `requestId`; a callback must never use handles its caller supplies.
///
///      Several extensions can inherit this contract: Solidity keeps a single copy, so request ids stay unique.
///
///      The request is recorded before the MPC network is called. State a callback needs should be read from
///      {_consumeDecryption}'s returned handles or written before {_requestDecryption}.
abstract contract MpcDecryptionRequests {
    /// @custom:storage-location erc7201:bubble.storage.MpcDecryptionRequests
    struct MpcDecryptionRequestsStorage {
        /// @dev The last id handed out; zero before the first request.
        uint256 lastRequestId;
        mapping(uint256 requestId => uint256[] handles) handles;
        /// @dev The callback each pending request was made for.
        mapping(uint256 requestId => bytes4 callbackSelector) callbacks;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.MpcDecryptionRequests")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant MPC_DECRYPTION_REQUESTS_STORAGE_LOCATION =
        0x4b3e5d49a845f1f11fc5a6f430b10537a69fdda72d3d2ebf0cd105152dcaa900;

    /// @dev A callback for `decryptID` was verified and consumed. Same event as bubble-core's `DecryptionCaller`:
    ///      the MPC relayer looks for it in the callback receipt.
    event SuccessDecryption(uint256 decryptID);

    /// @dev `requestId` is not pending: it was never requested or was already consumed.
    error MpcDecryptionUnknownRequest(uint256 requestId);

    /// @dev The callback for `requestId` carries `received` outputs for `expected` handles.
    error MpcDecryptionInvalidOutputs(uint256 requestId, uint256 expected, uint256 received);

    /// @dev The MPC signatures for `requestId` do not verify.
    error MpcDecryptionInvalidSignatures(uint256 requestId);

    /// @dev `requestId` was made for another callback than the one consuming it.
    error MpcDecryptionWrongCallback(uint256 requestId, bytes4 expected, bytes4 actual);

    /// @dev A decryption request needs at least one handle.
    error MpcDecryptionNoHandles();

    /// @dev Asks the MPC network to decrypt `handles` and call back `callbackSelector`. This contract must hold
    ///      rights on every handle. Request ids start at 1, so zero never names a request.
    function _requestDecryption(uint256[] memory handles, bytes4 callbackSelector)
        internal
        returns (uint256 requestId)
    {
        if (handles.length == 0) revert MpcDecryptionNoHandles();
        MpcDecryptionRequestsStorage storage $ = _getMpcDecryptionRequestsStorage();
        requestId = ++$.lastRequestId;
        $.handles[requestId] = handles;
        $.callbacks[requestId] = callbackSelector;
        MpcCore.requestDecryption(requestId, handles, callbackSelector);
    }

    /// @dev Verifies a callback for `requestId` and marks it consumed. `callbackSelector` is the selector of the
    ///      function consuming it. Reverts if the request is unknown, already consumed, made for another callback, or
    ///      not signed by the MPC network. The verifier itself reverts on a wrong signature count or a signature
    ///      from a non-signer, and returns false for repeated signers ({MpcDecryptionInvalidSignatures}).
    ///      `outputs[i]` is the ABI-encoded cleartext of the i-th handle.
    /// @return handles The handles the request was made for, as recorded; `outputs[i]` decrypts `handles[i]`.
    function _consumeDecryption(
        uint256 requestId,
        bytes4 callbackSelector,
        bytes[] calldata outputs,
        bytes[] calldata signatures
    ) internal returns (uint256[] memory handles) {
        MpcDecryptionRequestsStorage storage $ = _getMpcDecryptionRequestsStorage();
        handles = $.handles[requestId];
        if (handles.length == 0) revert MpcDecryptionUnknownRequest(requestId);
        bytes4 expected = $.callbacks[requestId];
        if (expected != callbackSelector) revert MpcDecryptionWrongCallback(requestId, expected, callbackSelector);
        if (handles.length != outputs.length) {
            revert MpcDecryptionInvalidOutputs(requestId, handles.length, outputs.length);
        }
        delete $.handles[requestId];
        delete $.callbacks[requestId];

        bool valid = GCDecryptionVerifier(BubbleAddresses.gcDecryptionVerifier()).verifyDecryptionSignatures(
            handles, outputs, signatures
        );
        if (!valid) revert MpcDecryptionInvalidSignatures(requestId);
        // Emitted before the callback body runs; a later revert in the body discards it with the rest.
        emit SuccessDecryption(requestId);
    }

    /// @dev The handles and callback of pending request `requestId`; empty and zero if it is not pending.
    function _pendingDecryption(uint256 requestId)
        internal
        view
        returns (uint256[] memory handles, bytes4 callbackSelector)
    {
        MpcDecryptionRequestsStorage storage $ = _getMpcDecryptionRequestsStorage();
        return ($.handles[requestId], $.callbacks[requestId]);
    }

    function _getMpcDecryptionRequestsStorage() private pure returns (MpcDecryptionRequestsStorage storage $) {
        assembly {
            $.slot := MPC_DECRYPTION_REQUESTS_STORAGE_LOCATION
        }
    }
}
