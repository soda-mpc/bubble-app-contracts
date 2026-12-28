// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC1363} from "@openzeppelin/contracts/token/ERC20/extensions/ERC1363.sol";

/// @notice Test underlying with a USDC-style `isBlacklisted(address)` getter that anyone can set, and ERC-1363
///         `transferAndCall`. Unlike BlockableERC20 it does not block transfers itself, so a test can tell a wrapper
///         denylist hold apart from a failed transfer. The getter can be switched to misbehave.
contract BlacklistERC20Mock is ERC1363 {
    enum GetterMode {
        Normal,
        /// Reverts.
        Revert,
        /// Returns one word that is not 0 or 1.
        NotABool,
        /// Returns two words.
        WrongLength
    }

    mapping(address => bool) private _blacklisted;
    GetterMode public getterMode;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlacklisted(address account, bool blacklisted) external {
        _blacklisted[account] = blacklisted;
    }

    function setGetterMode(GetterMode mode) external {
        getterMode = mode;
    }

    function isBlacklisted(address account) external view returns (bool) {
        GetterMode mode = getterMode;
        if (mode == GetterMode.Revert) revert("getter broken");
        if (mode == GetterMode.NotABool) {
            assembly {
                mstore(0x00, 2)
                return(0x00, 0x20)
            }
        }
        if (mode == GetterMode.WrongLength) {
            assembly {
                mstore(0x00, 1)
                mstore(0x20, 1)
                return(0x00, 0x40)
            }
        }
        return _blacklisted[account];
    }
}
