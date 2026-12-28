// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984ERC20Wrapper} from "../token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @notice Test-only ERC-7984 wrapper, deployed without a proxy. No mint or burn besides wrap and unwrap.
contract ERC7984ERC20WrapperMock is ERC7984ERC20Wrapper {
    constructor(IERC20 underlying_, string memory name_, string memory symbol_) initializer {
        __ERC7984_init(name_, symbol_, "");
        __ERC7984ERC20Wrapper_init(underlying_);
    }
}
