// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984ERC20WrapperRecovery} from "../token/ERC7984/extensions/ERC7984ERC20WrapperRecovery.sol";

/// @notice Test-only {ERC7984ERC20Wrapper} with the denylist and {ERC7984ERC20WrapperRecovery}, deployed without a
///         proxy. Anyone can change the list and recover funds. Deployed with a zero delay it starts without recovery,
///         like a live token that adds it later: {initializeRecovery} then plays the upgrade. Lowers the minimum delay to
///         zero, so tests can wait out a short one and the initializer's own zero check is what rejects 0. Anyone can
///         call {initializeRecovery}.
contract ERC7984ERC20WrapperRecoveryMock is ERC7984ERC20WrapperRecovery {
    constructor(
        IERC20 underlying_,
        string memory name_,
        string memory symbol_,
        bytes4 underlyingDenyListSelector_,
        uint256 recoveryDelay_
    ) initializer {
        __ERC7984_init(name_, symbol_, "");
        __ERC7984ERC20Wrapper_init(underlying_);
        __ERC7984ERC20WrapperDenylist_init(new address[](0), underlyingDenyListSelector_);
        if (recoveryDelay_ != 0) __ERC7984ERC20WrapperRecovery_init(recoveryDelay_);
    }

    function initializeRecovery(uint256 recoveryDelay_) external reinitializer(2) {
        __ERC7984ERC20WrapperRecovery_init(recoveryDelay_);
    }

    function _minRecoveryDelay() internal pure override returns (uint256) {
        return 0;
    }

    function blockUser(address user) external {
        _blockUser(user);
    }

    function unblockUser(address user) external {
        _unblockUser(user);
    }

    function recoverBlockedFunds(address blocked, address to) external returns (bytes32) {
        return _toBytes32(_recoverBlockedFunds(blocked, to));
    }

    function recoverParkedUnwrap(bytes32 unwrapRequestId, address to) external returns (uint256) {
        return _recoverParkedUnwrap(unwrapRequestId, to);
    }
}
