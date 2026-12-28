// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984} from "../token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "../token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ERC7984ERC20WrapperDenylist} from "../token/ERC7984/extensions/ERC7984ERC20WrapperDenylist.sol";
import {ERC7984ERC20WrapperPausable} from "../token/ERC7984/extensions/ERC7984ERC20WrapperPausable.sol";

/// @notice Test-only wrapper combining {ERC7984ERC20WrapperDenylist} and {ERC7984ERC20WrapperPausable}, deployed
///         without a proxy. It shows the full set of overrides the combination needs; each one only calls `super`,
///         so both mixins' checks and payout holds run. Anyone can change the list and the pauser, and unpause.
contract ERC7984ERC20WrapperDenylistPausableMock is ERC7984ERC20WrapperDenylist, ERC7984ERC20WrapperPausable {
    constructor(IERC20 underlying_, address pauser_) initializer {
        __ERC7984_init("Composed", "cCMP", "");
        __ERC7984ERC20Wrapper_init(underlying_);
        __ERC7984ERC20WrapperDenylist_init(new address[](0), bytes4(0));
        __ERC7984Pausable_init(pauser_);
    }

    function blockUser(address user) external {
        _blockUser(user);
    }

    function unblockUser(address user) external {
        _unblockUser(user);
    }

    function setPauser(address pauser_) external {
        _setPauser(pauser_);
    }

    function unpause() external {
        _unpause();
    }

    // --- The overrides the combination needs -----------------------------------------------------

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        override(ERC7984ERC20WrapperDenylist, ERC7984ERC20WrapperPausable)
        returns (gtUint256)
    {
        return super._update(from, to, amount, bypassRestrictions);
    }

    function _isUnwrapPayoutAllowed(address holder, address receiver)
        internal
        view
        override(ERC7984ERC20WrapperDenylist, ERC7984ERC20WrapperPausable)
        returns (bool)
    {
        return super._isUnwrapPayoutAllowed(holder, receiver);
    }

    function _setOperator(address holder, address operator, uint48 until)
        internal
        override(ERC7984, ERC7984ERC20WrapperDenylist)
    {
        super._setOperator(holder, operator, until);
    }

    function _unwrap(address from, address to, gtUint256 amount)
        internal
        override(ERC7984ERC20Wrapper, ERC7984ERC20WrapperDenylist)
        returns (bytes32)
    {
        return super._unwrap(from, to, amount);
    }

    function onTransferReceived(address operator, address from, uint256 amount, bytes calldata data)
        public
        override(ERC7984ERC20Wrapper, ERC7984ERC20WrapperDenylist)
        returns (bytes4)
    {
        return super.onTransferReceived(operator, from, amount, data);
    }

    function decimals() public view override(ERC7984ERC20Wrapper, ERC7984ERC20WrapperPausable) returns (uint8) {
        return super.decimals();
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC7984ERC20Wrapper, ERC7984ERC20WrapperPausable)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}
