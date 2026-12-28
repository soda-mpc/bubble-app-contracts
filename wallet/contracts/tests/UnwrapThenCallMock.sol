// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC7984ERC20Wrapper} from "../token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @notice Test-only holder: requests an unwrap of its whole balance and then makes one arbitrary call, in the same
///         transaction. The MPC callback is therefore guaranteed to land after that call (e.g. a pause, or the
///         recipient being blacklisted).
contract UnwrapThenCallMock {
    function unwrapAllThenCall(ERC7984ERC20Wrapper token, address to, address target, bytes calldata data)
        external
        returns (bytes32 unwrapRequestId)
    {
        unwrapRequestId = token.unwrap(address(this), to, token.confidentialBalanceOf(address(this)));
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
