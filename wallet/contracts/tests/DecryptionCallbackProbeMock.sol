// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC7984} from "../interfaces/IERC7984.sol";

interface IDisclosureAndUnwrap {
    function requestDiscloseEncryptedAmount(bytes32 handle) external returns (uint256 requestId);
    function finalizeDisclosure(uint256 requestId, bytes[] calldata outputs, bytes[] calldata signatures) external;
    function unwrap(address from, address to, bytes32 amount) external returns (bytes32 unwrapRequestId);
    function finalizeUnwrap(uint256 requestId, bytes[] calldata outputs, bytes[] calldata signatures) external;
}

/// @notice Test-only holder that opens a decryption request and, in the same transaction, tries to settle it through
///         the other callback of a token with both disclosure and unwrap. The MPC push cannot land in between, so
///         the attempt always meets a pending request. It records the revert data.
contract DecryptionCallbackProbeMock {
    uint256 public lastRequestId;
    bytes public lastRevert;

    /// @notice Discloses this contract's balance, then tries to settle the request as an unwrap.
    function discloseThenFinalizeUnwrap(IDisclosureAndUnwrap token) external {
        bytes32 balance = IERC7984(address(token)).confidentialBalanceOf(address(this));
        lastRequestId = token.requestDiscloseEncryptedAmount(balance);
        _tryCallback(address(token), IDisclosureAndUnwrap.finalizeUnwrap.selector);
    }

    /// @notice Unwraps this contract's balance to itself, then tries to settle the request as a disclosure.
    function unwrapThenFinalizeDisclosure(IDisclosureAndUnwrap token) external {
        bytes32 balance = IERC7984(address(token)).confidentialBalanceOf(address(this));
        lastRequestId = uint256(token.unwrap(address(this), address(this), balance));
        _tryCallback(address(token), IDisclosureAndUnwrap.finalizeDisclosure.selector);
    }

    function _tryCallback(address token, bytes4 selector) private {
        bytes[] memory outputs = new bytes[](1);
        outputs[0] = abi.encode(uint256(1));
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(selector, lastRequestId, outputs, new bytes[](0)));
        require(!ok, "settled through the wrong callback");
        lastRevert = ret;
    }
}
