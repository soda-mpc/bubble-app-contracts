// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984ERC20WrapperDenylist} from "../token/ERC7984/extensions/ERC7984ERC20WrapperDenylist.sol";

/// @notice Test-only {ERC7984ERC20Wrapper} with {ERC7984ERC20WrapperDenylist}, deployed without a proxy. Anyone can
///         change the list and the underlying getter, so a test contract can do it in the same transaction as an
///         unwrap request. Adds an extra list through {_blockStatus}, as an extension would.
contract ERC7984ERC20WrapperDenylistMock is ERC7984ERC20WrapperDenylist {
    mapping(address => bool) public isOnExtraList;

    constructor(
        IERC20 underlying_,
        string memory name_,
        string memory symbol_,
        address[] memory blockedUsers_,
        bytes4 underlyingDenyListSelector_
    ) initializer {
        __ERC7984_init(name_, symbol_, "");
        __ERC7984ERC20Wrapper_init(underlying_);
        __ERC7984ERC20WrapperDenylist_init(blockedUsers_, underlyingDenyListSelector_);
    }

    function blockUser(address user) external {
        _blockUser(user);
    }

    function unblockUser(address user) external {
        _unblockUser(user);
    }

    function setUnderlyingDenyListSelector(bytes4 selector) external {
        _setUnderlyingDenyListSelector(selector);
    }

    function setOnExtraList(address account, bool listed) external {
        isOnExtraList[account] = listed;
    }

    function _blockStatus(address user) internal view override returns (BlockStatus status) {
        status = super._blockStatus(user);
        if (status == BlockStatus.None && isOnExtraList[user]) status = BlockStatus.Blocked;
    }
}
