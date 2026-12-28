// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984} from "../ERC7984.sol";
import {MpcDecryptionRequests} from "../../../utils/MpcDecryptionRequests.sol";

/// @title ERC7984Disclosure
/// @notice Lets anyone with rights on an encrypted amount make it public, e.g. a holder proving a balance or a
///         payment. The cleartext ends up in the standard {AmountDisclosed} event.
/// @dev Decryption on Soda is asynchronous, so disclosure takes two steps:
///      - {requestDiscloseEncryptedAmount} checks that the caller holds rights on the handle and asks the MPC network
///        to decrypt it ({AmountDiscloseRequested});
///      - the network calls {finalizeDisclosure}, which verifies the MPC signatures and emits {AmountDisclosed}.
///
///      Who may disclose is whoever the GCACL lets use the handle, persistently or for the current transaction: a
///      holder its balances (current and past), either party of a transfer its amount, an operator the amount it moves
///      (in that transaction only), and with `ERC7984TotalSupplyObserver` the supply observer every supply value it
///      was permitted. Observers with full view access (`ERC7984Observers`) cannot: view access gives no use rights.
///
///      Only handles this token holds rights on can be disclosed: its balances, transfer amounts and supply, and
///      handles another contract chose to permit to it. {AmountDisclosed} states that `handle` decrypts to `amount`;
///      a consumer must check where the handle came from (e.g. {confidentialBalanceOf} or a {ConfidentialTransfer}
///      event).
///
///      The callback moves no funds and never reverts after verifying. A disclosure can be requested again by a
///      caller with persistent rights on the handle; a caller with transient rights (an operator) can request only in
///      the transaction that grants them. Disclosure is not stopped by a pause or a denylist: it changes no balance.
///
///      A token that wants to limit requests can override {requestDiscloseEncryptedAmount}.
///
///      The mixin keeps no state of its own: the handle of a request is the one {MpcDecryptionRequests} records
///      before calling the MPC network, and {finalizeDisclosure} publishes that recorded handle.
abstract contract ERC7984Disclosure is ERC7984, MpcDecryptionRequests {
    /// @dev `requester` asked for `handle` to be disclosed, as decryption request `requestId`.
    event AmountDiscloseRequested(bytes32 indexed handle, address indexed requester, uint256 indexed requestId);

    /// @dev This token holds no rights on `handle`, so the MPC network would not decrypt it for it.
    error ERC7984DisclosureUnknownHandle(bytes32 handle);

    /// @notice Asks the MPC network to decrypt `handle` and publish it in {AmountDisclosed}. The caller must hold
    ///         rights on `handle`.
    /// @return requestId The decryption request; settled by {finalizeDisclosure}.
    function requestDiscloseEncryptedAmount(bytes32 handle) public virtual returns (uint256 requestId) {
        gtUint256 value = _requireSenderPermitted(handle);
        if (!MpcCore.isPermitted(value, address(this))) revert ERC7984DisclosureUnknownHandle(handle);

        uint256[] memory handles = new uint256[](1);
        handles[0] = gtUint256.unwrap(value);
        requestId = _requestDecryption(handles, this.finalizeDisclosure.selector);
        emit AmountDiscloseRequested(handle, _msgSender(), requestId);
    }

    /// @notice MPC callback for a disclosure: emits {AmountDisclosed} with the decrypted amount.
    /// @dev Anyone may submit it; the MPC signatures authorize it. Each request settles once.
    function finalizeDisclosure(uint256 requestId, bytes[] calldata outputs, bytes[] calldata signatures)
        public
        virtual
    {
        uint256[] memory handles = _consumeDecryption(requestId, this.finalizeDisclosure.selector, outputs, signatures);
        emit AmountDisclosed(bytes32(handles[0]), abi.decode(outputs[0], (uint256)));
    }

    /// @notice The handle a pending disclosure request will publish, or zero if `requestId` is not pending.
    function pendingDisclosure(uint256 requestId) public view virtual returns (bytes32) {
        (uint256[] memory handles, bytes4 callbackSelector) = _pendingDecryption(requestId);
        if (callbackSelector != this.finalizeDisclosure.selector) return bytes32(0);
        return bytes32(handles[0]);
    }
}
