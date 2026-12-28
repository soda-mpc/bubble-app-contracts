// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title IERC7984Receiver
/// @notice Callback for contracts receiving ERC-7984 tokens through the `AndCall` transfer functions.
interface IERC7984Receiver {
    /// @notice Called by the token after `amount` was moved from `from` to this contract.
    /// @param operator The account that initiated the transfer: the token's caller, or the signer of a forwarded call
    /// @param from The account the tokens came from
    /// @param amount Handle to the amount actually received. This contract holds GCACL rights on it.
    /// @param data The `callData` passed to the transfer
    /// @return success A `gtBool` handle (as `bytes32`): encrypted true to keep the tokens, encrypted false to have
    ///         the token try to refund them. The receiver must hold GCACL rights on it and must grant the token at
    ///         least transient rights (`MpcCore.permitTransient(success, msg.sender)`). Zero counts as false.
    ///         Reverting reverts the whole transfer.
    function onConfidentialTransferReceived(address operator, address from, bytes32 amount, bytes calldata data)
        external
        returns (bytes32 success);
}
