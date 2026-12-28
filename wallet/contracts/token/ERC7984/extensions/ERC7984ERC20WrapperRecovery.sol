// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC7984ERC20WrapperDenylist} from "./ERC7984ERC20WrapperDenylist.sol";

/// @title ERC7984ERC20WrapperRecovery
/// @notice Lets the concrete token's admin recover the funds of an account blocked on this wrapper's own denylist,
///         once a delay has passed since the block: its whole confidential balance, and any parked unwrap payout
///         whose holder or recipient it is.
/// @dev Guards:
///      - only accounts on this wrapper's own list ({isBlockedOnWrapper}). The underlying's blacklist, and any list an
///        extension adds through {_blockStatus}, freeze an account but never make it recoverable: taking funds is
///        always an explicit decision of this token's admin, with a recorded start ({blockedSince});
///      - only once the delay has passed, so a mistaken block can be contested and undone first. Unblocking resets
///        the clock;
///      - the destination must not be blocked, nor be zero, this token or the blocked account itself;
///      - every recovery emits an event.
///
///      The delay is set once at initialization (changeable only by an upgrade), between {_minRecoveryDelay} (seven
///      days unless a concrete token overrides it) and {MAX_RECOVERY_DELAY}, and never zero. Until
///      {__ERC7984ERC20WrapperRecovery_init} runs, recovery is off.
///
///      An account's clock starts at the later of {blockedSince} and {recoveryStart} (when the initializer ran). So if
///      this mixin is added to a live token by an upgrade (run the initializer in a `reinitializer`), accounts blocked
///      before then still get the full delay to contest the block: until then a block only froze their funds.
///
///      A parked payout is recoverable once its holder or its recipient is recoverable, whatever parked it (a block,
///      a failed underlying transfer, another extension's hold).
///
///      Recovering a balance bypasses restrictions (`bypassRestrictions`), so a pause extension does not stop it: it
///      is the admin's emergency path. Operators of the blocked account are left as they are: none can be granted
///      while it is blocked, and none can move anything while it stays blocked.
///
///      Access control is left to the concrete token: expose {_recoverBlockedFunds} and {_recoverParkedUnwrap}
///      behind its own rule. {_recoverParkedUnwrap} transfers the underlying and is `nonReentrant` itself (the parked
///      entry is also removed first), so its external wrapper must not add the modifier again.
abstract contract ERC7984ERC20WrapperRecovery is ERC7984ERC20WrapperDenylist {
    using SafeERC20 for IERC20;

    /// @custom:storage-location erc7201:bubble.storage.ERC7984ERC20WrapperRecovery
    struct ERC7984ERC20WrapperRecoveryStorage {
        /// @dev Seconds an account must stay blocked; zero until initialized (recovery off).
        uint256 recoveryDelay;
        /// @dev When the initializer ran. No account's clock starts earlier.
        uint256 recoveryStart;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984ERC20WrapperRecovery")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_ERC20_WRAPPER_RECOVERY_STORAGE_LOCATION =
        0x29464cce3c30613023831f45d7cc14453456f4a6dd788489a42173b23402c500;

    /// @notice Longest recovery delay the initializer accepts.
    uint256 public constant MAX_RECOVERY_DELAY = 365 days;

    /// @dev Recovery is on, with `recoveryDelay`. The block's timestamp is {recoveryStart}.
    event RecoveryInitialized(uint256 recoveryDelay);

    /// @dev The confidential balance of `blocked` was moved to `to`. `amount` is the handle of what moved; `to`
    ///      can decrypt it.
    event BlockedFundsRecovered(address indexed blocked, address indexed to, bytes32 amount);

    /// @dev Parked unwrap `unwrapRequestId`, whose holder or recipient is `blocked`, was paid to `to`.
    event ParkedUnwrapRecovered(
        bytes32 indexed unwrapRequestId,
        address indexed blocked,
        address indexed to,
        uint256 amount
    );

    /// @dev `delay` is outside `[min, max]`.
    error ERC7984RecoveryInvalidDelay(uint256 delay, uint256 min, uint256 max);
    /// @dev Recovery is off: {__ERC7984ERC20WrapperRecovery_init} has not run.
    error ERC7984RecoveryNotConfigured();
    /// @dev `account` is not on this wrapper's own denylist.
    error ERC7984RecoveryNotBlocked(address account);
    /// @dev The delay for `account` has not passed; recovery is possible from `recoverableAt`.
    error ERC7984RecoveryTooEarly(address account, uint256 recoverableAt);
    /// @dev Neither the holder nor the recipient of the parked unwrap is recoverable now.
    error ERC7984RecoveryParkedUnwrapNotRecoverable(bytes32 unwrapRequestId);
    /// @dev `to` cannot receive recovered funds: zero, this token, or the blocked account itself.
    error ERC7984RecoveryInvalidDestination(address to);

    /// @param recoveryDelay_ Seconds an account must stay blocked before its funds can be recovered, between
    ///        {_minRecoveryDelay} and {MAX_RECOVERY_DELAY}. Zero is always rejected: it means recovery is off.
    function __ERC7984ERC20WrapperRecovery_init(uint256 recoveryDelay_) internal onlyInitializing {
        uint256 min = _minRecoveryDelay();
        if (recoveryDelay_ == 0 || recoveryDelay_ < min || recoveryDelay_ > MAX_RECOVERY_DELAY) {
            revert ERC7984RecoveryInvalidDelay(recoveryDelay_, min, MAX_RECOVERY_DELAY);
        }
        ERC7984ERC20WrapperRecoveryStorage storage $ = _getRecoveryStorage();
        $.recoveryDelay = recoveryDelay_;
        $.recoveryStart = block.timestamp;
        emit RecoveryInitialized(recoveryDelay_);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice Seconds an account must stay on this wrapper's denylist before its funds can be recovered. Zero
    ///         means recovery is off.
    function recoveryDelay() public view returns (uint256) {
        return _getRecoveryStorage().recoveryDelay;
    }

    /// @notice When recovery was set up. The clock of an account blocked earlier starts here.
    function recoveryStart() public view returns (uint256) {
        return _getRecoveryStorage().recoveryStart;
    }

    /// @notice When the funds of `account` become recoverable, or zero if it is not on this wrapper's denylist or
    ///         recovery is off.
    function recoverableAt(address account) public view returns (uint256) {
        return _recoverableAt(account);
    }

    /// @notice Whether the funds of `account` can be recovered now.
    function isRecoverable(address account) public view returns (bool) {
        uint256 at = _recoverableAt(account);
        return at != 0 && block.timestamp >= at;
    }

    // ---------------------------------------------------------------------------------------------
    // Recovery
    // ---------------------------------------------------------------------------------------------

    /// @dev Moves the whole confidential balance of `blocked` to `to`. The amount stays encrypted.
    function _recoverBlockedFunds(address blocked, address to) internal virtual returns (gtUint256 moved) {
        _requireConfigured();
        uint256 at = _recoverableAt(blocked);
        if (at == 0) revert ERC7984RecoveryNotBlocked(blocked);
        if (block.timestamp < at) revert ERC7984RecoveryTooEarly(blocked, at);
        _requireValidDestination(to, blocked);
        // bypassRestrictions: `blocked` would otherwise be refused by the denylist (and a pause).
        moved = _update(blocked, to, _balanceOf(blocked), true);
        emit BlockedFundsRecovered(blocked, to, _toBytes32(moved));
    }

    /// @dev Pays parked unwrap `unwrapRequestId` to `to` instead of its recipient. Its holder or its recipient must
    ///      be recoverable now. `nonReentrant`: it transfers the underlying.
    function _recoverParkedUnwrap(bytes32 unwrapRequestId, address to)
        internal
        virtual
        nonReentrant
        returns (uint256 amount)
    {
        _requireConfigured();
        (address holder, address receiver,) = parkedUnwrap(unwrapRequestId);
        address blocked;
        if (isRecoverable(holder)) blocked = holder;
        else if (isRecoverable(receiver)) blocked = receiver;
        else revert ERC7984RecoveryParkedUnwrapNotRecoverable(unwrapRequestId);
        _requireValidDestination(to, blocked);

        amount = _removeParkedUnwrap(unwrapRequestId).amount;
        IERC20(underlying()).safeTransfer(to, amount);
        emit ParkedUnwrapRecovered(unwrapRequestId, blocked, to, amount);
    }

    /// @dev When the funds of `account` become recoverable, or zero if never. The single hook both recovery
    ///      functions and the views use: the later of {blockedSince} and {recoveryStart}, plus the delay.
    function _recoverableAt(address account) internal view virtual returns (uint256) {
        ERC7984ERC20WrapperRecoveryStorage storage $ = _getRecoveryStorage();
        uint256 delay = $.recoveryDelay;
        uint256 since = blockedSince(account);
        if (delay == 0 || since == 0) return 0;
        uint256 start = $.recoveryStart;
        return (since > start ? since : start) + delay;
    }

    /// @dev Shortest delay the initializer accepts. A concrete token may raise it; only tests should lower it. A
    ///      zero delay is rejected whatever this returns.
    function _minRecoveryDelay() internal pure virtual returns (uint256) {
        return 7 days;
    }

    function _requireValidDestination(address to, address blocked) internal view virtual {
        if (to == address(0) || to == address(this) || to == blocked) revert ERC7984RecoveryInvalidDestination(to);
        _requireNotBlocked(to);
    }

    function _requireConfigured() private view {
        if (_getRecoveryStorage().recoveryDelay == 0) revert ERC7984RecoveryNotConfigured();
    }

    function _getRecoveryStorage() private pure returns (ERC7984ERC20WrapperRecoveryStorage storage $) {
        assembly {
            $.slot := ERC7984_ERC20_WRAPPER_RECOVERY_STORAGE_LOCATION
        }
    }
}
