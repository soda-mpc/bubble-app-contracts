// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC7984} from "../interfaces/IERC7984.sol";

interface IERC7984Disclosable {
    function requestDiscloseEncryptedAmount(bytes32 handle) external returns (uint256 requestId);
}

/// @notice Test-only operator contract. Moves a holder's tokens to a third party, so its only rights on the moved
///         amount are the transient ones the token grants operators.
contract ERC7984OperatorMock {
    /// @dev Whether this contract held rights on the moved amount right after the first transfer.
    bool public hadRightsInTx;

    /// @notice Moves `value` from `from` to `to`, then moves the returned handle again. The second move needs this
    ///         contract's rights on the handle the first one returned.
    function moveTwice(IERC7984 token, address from, address to, uint256 value) external {
        gtUint256 amount = MpcCore.setPublic256(value);
        MpcCore.permitTransient(amount, address(token));
        bytes32 moved = token.confidentialTransferFrom(from, to, bytes32(gtUint256.unwrap(amount)));
        hadRightsInTx = MpcCore.isPermitted(gtUint256.wrap(uint256(moved)), address(this));
        token.confidentialTransferFrom(from, to, moved);
    }

    /// @notice Moves an amount the caller validated off-chain for itself, with this contract as the app, from the
    ///         caller to `to`. How a contract takes its users' inputs: nobody else can spend them through it.
    function moveInput(IERC7984 token, address to, bytes32 handle, bytes[] calldata signatures) external {
        gtUint256 amount = MpcCore.verifyInput(gtUint256.wrap(uint256(handle)), signatures);
        MpcCore.permitTransient(amount, address(token));
        token.confidentialTransferFrom(msg.sender, to, handle);
    }

    /// @dev The handle {moveAndDisclose} moved last.
    bytes32 public lastMoved;

    /// @notice Moves `value` from `from` to `to`, then asks the token to disclose the moved amount, in the same
    ///         transaction: the only one in which this contract holds rights on it.
    function moveAndDisclose(IERC7984 token, address from, address to, uint256 value)
        external
        returns (uint256 requestId)
    {
        gtUint256 amount = MpcCore.setPublic256(value);
        MpcCore.permitTransient(amount, address(token));
        lastMoved = token.confidentialTransferFrom(from, to, bytes32(gtUint256.unwrap(amount)));
        requestId = IERC7984Disclosable(address(token)).requestDiscloseEncryptedAmount(lastMoved);
    }

    /// @notice Asks the token to disclose `handle`, in a transaction of its own.
    function disclose(IERC7984 token, bytes32 handle) external returns (uint256) {
        return IERC7984Disclosable(address(token)).requestDiscloseEncryptedAmount(handle);
    }

    /// @notice Whether this contract holds rights on `handle` now.
    function hasRights(bytes32 handle) external view returns (bool) {
        return MpcCore.isPermitted(gtUint256.wrap(uint256(handle)), address(this));
    }
}
