// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {MpcDecryptionRequests} from "../utils/MpcDecryptionRequests.sol";

/// @notice Test-only user of {MpcDecryptionRequests}. Its callback {onDecrypted} runs every check and then always
///         reverts, so the MPC network's push never settles a request and tests can submit their own callbacks
///         against it.
contract MpcDecryptionRequestsMock is MpcDecryptionRequests {
    /// @dev Emitted by {onDecrypted} when every check passed, right before it reverts.
    error MpcDecryptionRequestsMockChecksPassed(uint256 requestId);

    event Requested(uint256 requestId);

    /// @notice Requests the decryption of `value`, to be called back on {onDecrypted}.
    function request(uint256 value) external returns (uint256 requestId) {
        gtUint256 handle = MpcCore.setPublic256(value);
        MpcCore.permitThis(handle);
        uint256[] memory handles = new uint256[](1);
        handles[0] = gtUint256.unwrap(handle);
        requestId = _requestDecryption(handles, this.onDecrypted.selector);
        emit Requested(requestId);
    }

    /// @notice Requests a decryption of no handles.
    function requestNothing() external returns (uint256) {
        return _requestDecryption(new uint256[](0), this.onDecrypted.selector);
    }

    /// @notice The callback requests are made for. Reverts with {MpcDecryptionRequestsMockChecksPassed} once the
    ///         request is verified, which also undoes its consumption.
    function onDecrypted(uint256 requestId, bytes[] calldata outputs, bytes[] calldata signatures) external {
        _consumeDecryption(requestId, this.onDecrypted.selector, outputs, signatures);
        revert MpcDecryptionRequestsMockChecksPassed(requestId);
    }

    /// @notice Another callback, which no request is made for.
    function otherCallback(uint256 requestId, bytes[] calldata outputs, bytes[] calldata signatures) external {
        _consumeDecryption(requestId, this.otherCallback.selector, outputs, signatures);
    }
}
