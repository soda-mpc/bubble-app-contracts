// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984ERC20WrapperRecovery} from "../token/ERC7984/extensions/ERC7984ERC20WrapperRecovery.sol";

/// @notice Test-only {ERC7984ERC20WrapperRecovery} with the mixin's default minimum delay, to test that bound.
///         Starts without recovery; anyone can call {initializeRecovery}.
contract ERC7984ERC20WrapperRecoveryDefaultsMock is ERC7984ERC20WrapperRecovery {
    constructor(IERC20 underlying_) initializer {
        __ERC7984_init("Defaults", "cDEF", "");
        __ERC7984ERC20Wrapper_init(underlying_);
        __ERC7984ERC20WrapperDenylist_init(new address[](0), bytes4(0));
    }

    function initializeRecovery(uint256 recoveryDelay_) external reinitializer(2) {
        __ERC7984ERC20WrapperRecovery_init(recoveryDelay_);
    }
}
