// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984ERC20Wrapper} from "./ERC7984ERC20Wrapper.sol";

/// @title ERC7984ERC20WrapperDenylist
/// @notice Blocks denylisted accounts from moving, receiving, wrapping or unwrapping tokens. An account is blocked
///         if it is on this wrapper's own list or on the underlying token's blacklist (e.g. USDC
///         `isBlacklisted(address)`, USDT `getBlackListStatus(address)`).
/// @dev Checked, the zero address always exempt (mints and burns):
///      - every balance change: `from`, `to`, and the caller when it is not `from` (an operator, or the depositor
///        of a wrap). On an ERC-1363 wrap the caller is the underlying itself, which is exempt (USDC-style
///        tokens blacklist their own address);
///      - ERC-1363 wraps: the token `from` and the `operator` (the ERC-20 spender);
///      - unwrap requests: the recipient (holder and operator are covered by the burn);
///      - granting an operator ({setOperator} with an expiry not yet passed): the holder and the operator. Revoking
///        (`until = 0`, or any passed expiry) is always allowed. An operator granted before a block stays, but it
///        cannot move anything while the holder or the operator is blocked;
///      - unwrap settlement and parked claims: the holder and the recipient, through `_isUnwrapPayoutAllowed`. If
///        either is blocked the payout is parked and the callback does not revert. It is paid, only to the recorded
///        recipient, once neither is blocked. While parked it stays in contract storage, where a recovery extension
///        can reach it.
///
///      The operator is checked when the unwrap is requested.
///
///      {blockedSince} records when an account went on this wrapper's own list, so a recovery extension can require
///      a delay after blocking. The underlying's blacklist has no such record: it freezes, but does not start a
///      recovery clock.
///
///      Refunds of `confidentialTransferAndCall` (`bypassRestrictions`) are exempt: they belong to a transfer
///      that already passed the checks in the same transaction.
///
///      The underlying is queried with `staticcall(selector, account)` and must return one ABI-encoded bool. Setting
///      a selector probes it once (on this contract's address), so a getter that is missing or returns anything else
///      is rejected at configuration. If it later stops answering (e.g. the underlying is upgraded), balance changes
///      revert until the selector is fixed or set to zero, and unwrap settlement parks the payout. At most 32 bytes
///      of the answer are copied.
///
///      Every check, reverting or not, and {isBlocked} go through one non-reverting hook, {_blockStatus}. To add a
///      list, override it: balance changes, operator grants and unwrap settlement then all follow. The other public
///      views report one list each and are not virtual.
///
///      Access control is left to the concrete token: expose {_blockUser}, {_unblockUser} and
///      {_setUnderlyingDenyListSelector} behind its own rule. {__ERC7984ERC20WrapperDenylist_init} must run after
///      {__ERC7984ERC20Wrapper_init}, since it probes the underlying.
abstract contract ERC7984ERC20WrapperDenylist is ERC7984ERC20Wrapper {
    /// @custom:storage-location erc7201:bubble.storage.ERC7984ERC20WrapperDenylist
    struct ERC7984ERC20WrapperDenylistStorage {
        /// @dev When the account was put on this wrapper's list; zero if it is not on it.
        mapping(address account => uint256 timestamp) blockedSince;
        /// @dev Selector of the underlying's `(address) -> bool` blacklist getter; zero disables the check.
        bytes4 underlyingDenyListSelector;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984ERC20WrapperDenylist")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_ERC20_WRAPPER_DENYLIST_STORAGE_LOCATION =
        0x2a2bc95cee6adb8281e9e93ee23c336b84d5deb8e2cd3d79962dfef528772000;

    event UserBlocked(address indexed user);
    event UserUnblocked(address indexed user);
    /// @dev The underlying blacklist getter is now `selector`; zero means the check is off.
    event UnderlyingDenyListSelectorUpdated(bytes4 indexed selector);

    /// @dev Result of {_blockStatus}.
    enum BlockStatus {
        /// Not blocked.
        None,
        /// On this wrapper's own list, or on a list an extension adds.
        Blocked,
        /// On the underlying token's blacklist.
        BlockedOnUnderlying,
        /// The underlying blacklist getter reverted.
        UnderlyingQueryFailed,
        /// The underlying blacklist getter did not answer one bool.
        InvalidUnderlyingResponse
    }

    /// @dev `user` is on this wrapper's denylist, or on a list an extension adds through {_blockStatus}.
    error ERC7984DenylistBlockedAccount(address user);
    /// @dev `user` is on the underlying token's blacklist.
    error ERC7984DenylistBlockedOnUnderlying(address user);
    /// @dev The zero address cannot be blocked: mints and burns are always exempt.
    error ERC7984DenylistInvalidUser(address user);
    error ERC7984DenylistAlreadyBlocked(address user);
    error ERC7984DenylistNotBlocked(address user);
    /// @dev The underlying blacklist getter is already `selector`.
    error ERC7984DenylistSelectorAlreadySet(bytes4 selector);
    /// @dev The underlying blacklist getter reverted.
    error ERC7984DenylistUnderlyingQueryFailed();
    /// @dev The underlying blacklist getter did not return one 32-byte word.
    error ERC7984DenylistInvalidUnderlyingResponse();

    /// @param blockedUsers Accounts to put on this wrapper's list from the start. May be empty.
    /// @param underlyingDenyListSelector_ The underlying's `(address) -> bool` blacklist getter, e.g. `0xfe575a87`
    ///        (USDC `isBlacklisted`) or `0x59bf1abe` (USDT `getBlackListStatus`); zero for none.
    function __ERC7984ERC20WrapperDenylist_init(address[] memory blockedUsers, bytes4 underlyingDenyListSelector_)
        internal
        onlyInitializing
    {
        for (uint256 i = 0; i < blockedUsers.length; i++) {
            _blockUser(blockedUsers[i]);
        }
        if (underlyingDenyListSelector_ != bytes4(0)) _setUnderlyingDenyListSelector(underlyingDenyListSelector_);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice Whether `user` is blocked. This is the check integrators should use. Reverts like a balance change
    ///         would if the underlying getter is broken, unless `user` is on this wrapper's list.
    function isBlocked(address user) public view returns (bool) {
        BlockStatus status = _blockStatus(user);
        _revertIfQueryError(status);
        return status != BlockStatus.None;
    }

    /// @notice Whether `user` is on this wrapper's own denylist.
    function isBlockedOnWrapper(address user) public view returns (bool) {
        return _getDenylistStorage().blockedSince[user] != 0;
    }

    /// @notice When `user` was put on this wrapper's own denylist, or zero if it is not on it.
    function blockedSince(address user) public view returns (uint256) {
        return _getDenylistStorage().blockedSince[user];
    }

    /// @notice Whether the underlying token blacklists `user`. False when the check is off or for the zero address.
    ///         Reverts if the underlying getter is broken.
    function isBlockedOnUnderlying(address user) public view returns (bool) {
        if (user == address(0)) return false;
        BlockStatus status = _queryUnderlyingDenyList(user);
        _revertIfQueryError(status);
        return status == BlockStatus.BlockedOnUnderlying;
    }

    /// @notice The underlying's blacklist getter selector; zero means the check is off.
    function getUnderlyingDenyListSelector() public view returns (bytes4) {
        return _getDenylistStorage().underlyingDenyListSelector;
    }

    // ---------------------------------------------------------------------------------------------
    // Enforcement
    // ---------------------------------------------------------------------------------------------

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        virtual
        override
        returns (gtUint256 transferred)
    {
        if (!bypassRestrictions) {
            // The caller when it acts for someone else: an operator, or the depositor of a wrap (from = 0). Not the
            // underlying minting through ERC-1363: {onTransferReceived} checks the token sender and spender instead.
            // `msg.sender` for the ERC-1363 hook, which the underlying always calls directly.
            address caller = _msgSender();
            if (caller != from && !(from == address(0) && msg.sender == underlying())) {
                _requireNotBlocked(caller);
            }
            _requireNotBlocked(from);
            _requireNotBlocked(to);
        }
        return super._update(from, to, amount, bypassRestrictions);
    }

    /// @dev ERC-1363 wrap: `msg.sender` is the underlying here, so check the token sender and its operator.
    function onTransferReceived(address operator, address from, uint256 amount, bytes calldata data)
        public
        virtual
        override
        returns (bytes4)
    {
        _requireNotBlocked(from);
        if (operator != from) _requireNotBlocked(operator);
        return super.onTransferReceived(operator, from, amount, data);
    }

    /// @dev The burn checks holder and operator; the recipient is checked here.
    function _unwrap(address from, address to, gtUint256 amount)
        internal
        virtual
        override
        returns (bytes32 unwrapRequestId)
    {
        _requireNotBlocked(to);
        return super._unwrap(from, to, amount);
    }

    /// @dev Granting needs the holder and the operator unblocked; revoking (an expiry already passed) never does, so
    ///      a blocked holder can still drop an operator.
    function _setOperator(address holder, address operator, uint48 until) internal virtual override {
        if (until >= block.timestamp) {
            _requireNotBlocked(holder);
            _requireNotBlocked(operator);
        }
        super._setOperator(holder, operator, until);
    }

    /// @dev Holds the payout while the holder or the recipient is blocked. Never reverts: a failing underlying query
    ///      holds it too.
    function _isUnwrapPayoutAllowed(address holder, address receiver) internal view virtual override returns (bool) {
        return _blockStatus(holder) == BlockStatus.None && _blockStatus(receiver) == BlockStatus.None
            && super._isUnwrapPayoutAllowed(holder, receiver);
    }

    /// @dev Whether `user` is blocked, and by what. Never reverts, so unwrap settlement can use it. The zero address
    ///      is never blocked. The single hook for every check: override it to add a list (return
    ///      {BlockStatus.Blocked} for an account on it, after `super` returned {BlockStatus.None}).
    function _blockStatus(address user) internal view virtual returns (BlockStatus) {
        if (user == address(0)) return BlockStatus.None;
        if (isBlockedOnWrapper(user)) return BlockStatus.Blocked;
        return _queryUnderlyingDenyList(user);
    }

    /// @dev Reverts if `user` is blocked, or if the underlying getter is broken. The zero address is exempt.
    function _requireNotBlocked(address user) internal view {
        BlockStatus status = _blockStatus(user);
        if (status == BlockStatus.Blocked) revert ERC7984DenylistBlockedAccount(user);
        if (status == BlockStatus.BlockedOnUnderlying) revert ERC7984DenylistBlockedOnUnderlying(user);
        _revertIfQueryError(status);
    }

    // ---------------------------------------------------------------------------------------------
    // Configuration
    // ---------------------------------------------------------------------------------------------

    function _blockUser(address user) internal virtual {
        if (user == address(0)) revert ERC7984DenylistInvalidUser(user);
        ERC7984ERC20WrapperDenylistStorage storage $ = _getDenylistStorage();
        if ($.blockedSince[user] != 0) revert ERC7984DenylistAlreadyBlocked(user);
        $.blockedSince[user] = block.timestamp;
        emit UserBlocked(user);
    }

    function _unblockUser(address user) internal virtual {
        ERC7984ERC20WrapperDenylistStorage storage $ = _getDenylistStorage();
        if ($.blockedSince[user] == 0) revert ERC7984DenylistNotBlocked(user);
        delete $.blockedSince[user];
        emit UserUnblocked(user);
    }

    /// @dev Zero disables the underlying check. A real getter with selector `0x00000000` is therefore not supported.
    ///      Reverts if `selector` is already set, or if a non-zero getter fails or does not answer one bool when
    ///      probed with this contract's address.
    function _setUnderlyingDenyListSelector(bytes4 selector) internal virtual {
        ERC7984ERC20WrapperDenylistStorage storage $ = _getDenylistStorage();
        if ($.underlyingDenyListSelector == selector) revert ERC7984DenylistSelectorAlreadySet(selector);
        $.underlyingDenyListSelector = selector;
        if (selector != bytes4(0)) _revertIfQueryError(_queryUnderlyingDenyList(address(this)));
        emit UnderlyingDenyListSelectorUpdated(selector);
    }

    /// @dev The underlying's answer for `user`: {BlockStatus.None}, {BlockStatus.BlockedOnUnderlying} or a query
    ///      error. Never reverts. Not blocked when the check is off.
    function _queryUnderlyingDenyList(address user) private view returns (BlockStatus) {
        bytes4 selector = _getDenylistStorage().underlyingDenyListSelector;
        if (selector == bytes4(0)) return BlockStatus.None;
        address target = underlying();
        bool success;
        uint256 size;
        uint256 word;
        // Copy at most one word of the answer, so a large return cannot cost memory expansion here. Decoded by
        // hand: abi.decode(data, (bool)) would revert on a word other than 0 or 1.
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            mstore(add(ptr, 0x04), user)
            success := staticcall(gas(), target, ptr, 0x24, 0x00, 0x20)
            size := returndatasize()
            word := mload(0x00)
        }
        if (!success) return BlockStatus.UnderlyingQueryFailed;
        if (size != 32 || word > 1) return BlockStatus.InvalidUnderlyingResponse;
        return word == 1 ? BlockStatus.BlockedOnUnderlying : BlockStatus.None;
    }

    function _revertIfQueryError(BlockStatus status) private pure {
        if (status == BlockStatus.UnderlyingQueryFailed) revert ERC7984DenylistUnderlyingQueryFailed();
        if (status == BlockStatus.InvalidUnderlyingResponse) revert ERC7984DenylistInvalidUnderlyingResponse();
    }

    function _getDenylistStorage() private pure returns (ERC7984ERC20WrapperDenylistStorage storage $) {
        assembly {
            $.slot := ERC7984_ERC20_WRAPPER_DENYLIST_STORAGE_LOCATION
        }
    }
}
