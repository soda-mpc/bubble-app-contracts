// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984} from "../ERC7984.sol";
import {ERC7984ERC20Wrapper} from "./ERC7984ERC20Wrapper.sol";
import {ERC7984Pausable} from "./ERC7984Pausable.sol";

/// @title ERC7984ERC20WrapperPausable
/// @notice {ERC7984Pausable} for an ERC-20 wrapper: while paused, nothing is wrapped (directly or through ERC-1363),
///         transferred or unwrapped, and {finalizeUnwrap} and {claimUnwrapped} pay nothing out.
/// @dev Wraps and unwrap requests are balance changes, so {ERC7984Pausable} already reverts them. An unwrap callback
///      that lands while paused does not revert; its payout is held through {_isUnwrapPayoutAllowed}: {finalizeUnwrap}
///      parks it, and {claimUnwrapped} reverts until the token is unpaused, then pays the recorded recipient.
///
///      The one exception is an admin recovery extension: `ERC7984ERC20WrapperRecovery` can still pay a parked
///      unwrap to a checked destination while paused. It is the admin's emergency path and does not consult
///      {_isUnwrapPayoutAllowed}.
///
///      Initialize with `__ERC7984Pausable_init(pauser)`: without it the pauser is zero and pausing is off.
///
///      Combined with `ERC7984ERC20WrapperDenylist`, the concrete token must override `_update`,
///      `_isUnwrapPayoutAllowed`, `_setOperator`, `_unwrap`, `onTransferReceived`, `decimals` and
///      `supportsInterface`, each only calling `super`, so both mixins' checks and holds run (see
///      `ERC7984ERC20WrapperDenylistPausableMock`).
abstract contract ERC7984ERC20WrapperPausable is ERC7984ERC20Wrapper, ERC7984Pausable {
    /// @dev Holds every payout while paused.
    function _isUnwrapPayoutAllowed(address holder, address receiver) internal view virtual override returns (bool) {
        return !paused() && super._isUnwrapPayoutAllowed(holder, receiver);
    }

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        virtual
        override(ERC7984, ERC7984Pausable)
        returns (gtUint256)
    {
        return super._update(from, to, amount, bypassRestrictions);
    }

    function decimals() public view virtual override(ERC7984, ERC7984ERC20Wrapper) returns (uint8) {
        return super.decimals();
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        virtual
        override(ERC7984, ERC7984ERC20Wrapper)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}
