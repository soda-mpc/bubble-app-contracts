// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Test-only contract without the ERC-7984 receiver hook whose fallback accepts any call and returns
///         nothing, as a Safe or a proxy does.
contract PermissiveFallbackMock {
    fallback() external payable {}
}
