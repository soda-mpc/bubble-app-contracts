// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC7984} from "../token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "../token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ERC7984ERC20WrapperDenylist} from "../token/ERC7984/extensions/ERC7984ERC20WrapperDenylist.sol";
import {ERC7984ERC20WrapperPausable} from "../token/ERC7984/extensions/ERC7984ERC20WrapperPausable.sol";
import {ERC7984Disclosure} from "../token/ERC7984/extensions/ERC7984Disclosure.sol";
import {ERC7984Observers} from "../token/ERC7984/extensions/ERC7984Observers.sol";
import {ERC7984Gasless} from "../token/ERC7984/extensions/ERC7984Gasless.sol";

/// @notice Test-only gasless wrapper with every extension whose user functions read the caller: denylist, pause,
///         disclosure and observers. Deployed without a proxy. Like the other composed mocks, anyone can change the
///         list, the observers and the forwarder, and unpause; only `pause` is the pauser's.
contract ERC7984GaslessExtensionsMock is
    ERC7984ERC20WrapperDenylist,
    ERC7984ERC20WrapperPausable,
    ERC7984Disclosure,
    ERC7984Observers,
    ERC7984Gasless
{
    constructor(IERC20 underlying_, address pauser_) initializer {
        __ERC7984_init("Confidential", "cTKN", "");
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

    function unpause() external {
        _unpause();
    }

    function addObserver(address observer) external {
        _addObserver(observer);
    }

    function setTrustedForwarder(address forwarder) external {
        _setTrustedForwarder(forwarder);
    }

    /// @dev `block.number` as contracts see it (the L1 block on Arbitrum), which GCACL's one-change-per-block rule
    ///      uses. Lets the tests wait for it to advance.
    function blockNumber() external view returns (uint256) {
        return block.number;
    }

    // --- The overrides the combination needs; each only calls `super` ----------------------------

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        override(ERC7984, ERC7984ERC20WrapperDenylist, ERC7984ERC20WrapperPausable)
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

    function decimals() public view override(ERC7984, ERC7984ERC20Wrapper, ERC7984ERC20WrapperPausable) returns (uint8) {
        return super.decimals();
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC7984, ERC7984ERC20Wrapper, ERC7984ERC20WrapperPausable)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }

    function _requireSenderPermitted(bytes32 amount)
        internal
        view
        override(ERC7984, ERC7984Gasless)
        returns (gtUint256)
    {
        return super._requireSenderPermitted(amount);
    }

    function _msgSender() internal view override(ContextUpgradeable, ERC7984Gasless) returns (address) {
        return super._msgSender();
    }

    function _msgData() internal view override(ContextUpgradeable, ERC7984Gasless) returns (bytes calldata) {
        return super._msgData();
    }

    function _contextSuffixLength() internal view override(ContextUpgradeable, ERC7984Gasless) returns (uint256) {
        return super._contextSuffixLength();
    }
}
