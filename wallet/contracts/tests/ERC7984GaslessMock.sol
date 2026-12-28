// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC7984} from "../token/ERC7984/ERC7984.sol";
import {ERC7984TxOriginInputs} from "../token/ERC7984/extensions/ERC7984TxOriginInputs.sol";
import {ERC7984Gasless} from "../token/ERC7984/extensions/ERC7984Gasless.sol";

/// @notice Test-only gasless ERC-7984 token: anyone can mint clear amounts, the owner sets the trusted forwarder.
///         Also accepts `tx.origin` inputs, to show that forwarded calls never do. Two-step ownership, so both owner
///         paths of `Ownable2Step` refuse forwarded calls. Deployed without a proxy.
contract ERC7984GaslessMock is ERC7984TxOriginInputs, ERC7984Gasless, Ownable2StepUpgradeable {
    constructor(string memory name_, string memory symbol_, string memory contractURI_) initializer {
        __ERC7984_init(name_, symbol_, contractURI_);
        __Ownable_init(msg.sender);
    }

    function mint(address to, uint256 amount) external returns (bytes32) {
        return _toBytes32(_mint(to, MpcCore.setPublic256(amount)));
    }

    function setTrustedForwarder(address forwarder) external onlyOwner {
        _setTrustedForwarder(forwarder);
    }

    /// @dev `Ownable` reads `_msgSender()`, so owner functions must refuse forwarded calls.
    function _checkOwner() internal view override {
        _requireNotForwarded();
        super._checkOwner();
    }

    /// @dev Accepting ownership checks the pending owner without `_checkOwner`.
    function acceptOwnership() public override {
        _requireNotForwarded();
        super.acceptOwnership();
    }

    function _isAuthorizedInputOwner(address owner) internal view override(ERC7984, ERC7984TxOriginInputs) returns (bool) {
        return super._isAuthorizedInputOwner(owner);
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
