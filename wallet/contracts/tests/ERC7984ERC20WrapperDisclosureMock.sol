// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984} from "../token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "../token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ERC7984Disclosure} from "../token/ERC7984/extensions/ERC7984Disclosure.sol";

/// @notice Test-only {ERC7984ERC20Wrapper} with {ERC7984Disclosure}, deployed without a proxy. Combines the two
///         decryption callbacks, so the tests can check that neither settles the other's requests.
contract ERC7984ERC20WrapperDisclosureMock is ERC7984ERC20Wrapper, ERC7984Disclosure {
    constructor(IERC20 underlying_, string memory name_, string memory symbol_) initializer {
        __ERC7984_init(name_, symbol_, "");
        __ERC7984ERC20Wrapper_init(underlying_);
    }

    function decimals() public view override(ERC7984, ERC7984ERC20Wrapper) returns (uint8) {
        return super.decimals();
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC7984, ERC7984ERC20Wrapper) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
