// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {ERC7984} from "../ERC7984.sol";

/// @title ERC7984Observers
/// @notice Observers (compliance, issuer, auditor) can decrypt every value this token can: all balances, all
///         transferred amounts and the total supply, past and future.
/// @dev The token grants each observer GCACL full view access (`permitFullViewAccess`, no expiry). The user
///      interactor then lets the observer decrypt any handle the token holds rights on, by asking for it on the
///      token's behalf (`encrypt-to-user` with `owner = token`, signed by the observer). The check runs at
///      decryption time (`GCACL.isPermittedToView(token, observer, handle)`), so:
///      - adding an observer costs one call and nothing per transfer;
///      - it covers values from before the observer was added;
///      - removing it takes effect at once for new decryption requests (values already read stay known). Removal,
///        including {renounceObserver}, needs GCACL unpaused.
///
///      An observer must be a key that can sign (an EOA): the user interactor identifies the requester by ECDSA
///      recovery and has no EIP-1271 path. A contract observer (e.g. a Safe) is granted and listed but can never
///      decrypt; give such a party a delegate EOA as its observer instead.
///
///      It covers every handle the token holds rights on. That includes handles another contract chose to permit to
///      this token, which is that contract's decision.
///
///      Unlike {ERC7984TotalSupplyObserver}, which permits the supply handle alone, an observer here sees everything.
///
///      Access control is left to the concrete token: expose {_addObserver} and {_removeObserver} behind its own
///      rule (e.g. `onlyOwner`). An observer can step down with {renounceObserver}.
///
///      GCACL allows one grant or revoke per (token, observer) per `block.number`, so adding and removing the same
///      observer in one block reverts (`AlreadyPermittedOrRevokedInSameBlock`). On Arbitrum `block.number` is the
///      L1 block number, so the gap there is about 12 seconds.
abstract contract ERC7984Observers is ERC7984 {
    using EnumerableSet for EnumerableSet.AddressSet;

    /// @custom:storage-location erc7201:bubble.storage.ERC7984Observers
    struct ERC7984ObserversStorage {
        EnumerableSet.AddressSet observers;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984Observers")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_OBSERVERS_STORAGE_LOCATION =
        0x6a555b6cf6945bef750afecdafaae47025544f8e62f3a83e6ea3fb176ca3ec00;

    /// @dev `observer` can now decrypt every value the token can.
    event ObserverAdded(address indexed observer);

    /// @dev `observer` can no longer decrypt the token's values.
    event ObserverRemoved(address indexed observer);

    /// @dev `observer` cannot be an observer (the zero address or this token).
    error ERC7984ObserversInvalidObserver(address observer);

    /// @dev `observer` is already an observer.
    error ERC7984ObserversAlreadyObserver(address observer);

    /// @notice Whether `account` is an observer.
    function isObserver(address account) public view virtual returns (bool) {
        return _getERC7984ObserversStorage().observers.contains(account);
    }

    /// @notice All observers. Meant for off-chain reads; the set is expected to stay small.
    function observers() public view virtual returns (address[] memory) {
        return _getERC7984ObserversStorage().observers.values();
    }

    /// @notice Number of observers.
    function observerCount() public view virtual returns (uint256) {
        return _getERC7984ObserversStorage().observers.length();
    }

    /// @notice The observer at `index`.
    function observerAt(uint256 index) public view virtual returns (address) {
        return _getERC7984ObserversStorage().observers.at(index);
    }

    /// @notice Gives up the caller's observer role. Does nothing if the caller is not an observer.
    function renounceObserver() public virtual {
        _removeObserver(_msgSender());
    }

    /// @dev Grants `observer` full view access over the token's values.
    function _addObserver(address observer) internal virtual {
        if (observer == address(0) || observer == address(this)) revert ERC7984ObserversInvalidObserver(observer);
        if (!_getERC7984ObserversStorage().observers.add(observer)) revert ERC7984ObserversAlreadyObserver(observer);
        MpcCore.permitFullViewAccess(observer, type(uint64).max);
        emit ObserverAdded(observer);
    }

    /// @dev Revokes `observer`'s view access. Does nothing if it is not an observer.
    function _removeObserver(address observer) internal virtual {
        if (_getERC7984ObserversStorage().observers.remove(observer)) {
            MpcCore.revokeFullViewPermission(observer);
            emit ObserverRemoved(observer);
        }
    }

    function _getERC7984ObserversStorage() private pure returns (ERC7984ObserversStorage storage $) {
        assembly {
            $.slot := ERC7984_OBSERVERS_STORAGE_LOCATION
        }
    }
}
