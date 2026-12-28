// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984ERC20WrapperPausable} from "../token/ERC7984/extensions/ERC7984ERC20WrapperPausable.sol";

/// @notice Test-only {ERC7984ERC20WrapperPausable}, deployed without a proxy. Anyone can set the pauser and
///         unpause; only the pauser can pause.
contract ERC7984ERC20WrapperPausableMock is ERC7984ERC20WrapperPausable {
    constructor(IERC20 underlying_, string memory name_, string memory symbol_, address pauser_) initializer {
        __ERC7984_init(name_, symbol_, "");
        __ERC7984ERC20Wrapper_init(underlying_);
        __ERC7984Pausable_init(pauser_);
    }

    function setPauser(address pauser_) external {
        _setPauser(pauser_);
    }

    function unpause() external {
        _unpause();
    }
}
