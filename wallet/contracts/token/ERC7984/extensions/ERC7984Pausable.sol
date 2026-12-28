// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {ERC7984} from "../ERC7984.sol";

/// @title ERC7984Pausable
/// @notice Lets a dedicated pauser stop every balance change: transfers, mints and burns. Only the concrete token
///         decides who unpauses.
/// @dev The pauser can only pause, so it can stop the token in an emergency without being able to restart it. A zero
///      pauser disables pausing. The concrete token must expose {_unpause} behind a role at least as strong as the
///      pauser's (e.g. the owner).
///
///      Refunds of `confidentialTransferAndCall` (`bypassRestrictions`) are not blocked: they belong to a transfer
///      that already passed this check in the same transaction. Nor is anything that changes no balance (operators,
///      disclosure), or an admin recovery extension (it moves balances with `bypassRestrictions` and pays parked
///      unwraps directly).
///
///      For an ERC-20 wrapper use {ERC7984ERC20WrapperPausable}: it also holds unwrap payouts while paused, which
///      this contract cannot, since the payout is not a balance change.
///
///      Access control is left to the concrete token: expose {_setPauser} and {_unpause} behind its own rule.
abstract contract ERC7984Pausable is ERC7984, PausableUpgradeable {
    /// @custom:storage-location erc7201:bubble.storage.ERC7984Pausable
    struct ERC7984PausableStorage {
        address pauser;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984Pausable")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_PAUSABLE_STORAGE_LOCATION =
        0x89cf601b676639e94ed664f4ab674f428800e8e75e53d0dba95d8c04b18c6800;

    /// @dev The account allowed to call {pause} is now `pauser` (zero disables pausing).
    event PauserUpdated(address indexed pauser);

    /// @dev `caller` is not the pauser.
    error ERC7984PausableUnauthorizedPauser(address caller);

    function __ERC7984Pausable_init(address pauser_) internal onlyInitializing {
        __Pausable_init();
        _setPauser(pauser_);
    }

    /// @notice The account allowed to pause, or zero if pausing is disabled.
    function pauser() public view virtual returns (address) {
        return _getERC7984PausableStorage().pauser;
    }

    /// @notice Stops every balance change. Only the pauser may call it.
    function pause() public virtual {
        // An unset pauser is the zero address, which msg.sender never is.
        if (msg.sender != pauser()) revert ERC7984PausableUnauthorizedPauser(msg.sender);
        _pause();
    }

    function _setPauser(address pauser_) internal virtual {
        _getERC7984PausableStorage().pauser = pauser_;
        emit PauserUpdated(pauser_);
    }

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        virtual
        override
        returns (gtUint256 transferred)
    {
        if (!bypassRestrictions) _requireNotPaused();
        return super._update(from, to, amount, bypassRestrictions);
    }

    function _getERC7984PausableStorage() private pure returns (ERC7984PausableStorage storage $) {
        assembly {
            $.slot := ERC7984_PAUSABLE_STORAGE_LOCATION
        }
    }
}
