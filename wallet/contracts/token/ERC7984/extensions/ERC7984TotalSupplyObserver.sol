// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984} from "../ERC7984.sol";

/// @title ERC7984TotalSupplyObserver
/// @notice Lets one designated account (an issuer, auditor or multisig) decrypt the confidential total supply.
/// @dev The core permits the supply handle to the token only, so nobody can read it. This extension also permits
///      every new supply handle to the observer: once when the observer is set, then on each mint and burn.
///      Transfers do not change the supply, so they cost nothing extra.
///
///      Access control is left to the concrete token: expose {_setTotalSupplyObserver} behind its own rule
///      (e.g. `onlyOwner`).
///
///      A replaced observer keeps the values it already received and receives none of the later ones.
abstract contract ERC7984TotalSupplyObserver is ERC7984 {
    /// @custom:storage-location erc7201:bubble.storage.ERC7984TotalSupplyObserver
    struct ERC7984TotalSupplyObserverStorage {
        address observer;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984TotalSupplyObserver")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_TOTAL_SUPPLY_OBSERVER_STORAGE_LOCATION =
        0xc0eed8c08309cac3ea3b6cd48128e11c059f129e829de2a88d62b7fae8948d00;

    /// @dev The account allowed to decrypt the total supply changed from `oldObserver` to `newObserver`.
    event TotalSupplyObserverSet(address indexed oldObserver, address indexed newObserver);

    /// @notice The account allowed to decrypt the total supply, or zero if none.
    function totalSupplyObserver() public view virtual returns (address) {
        return _getERC7984TotalSupplyObserverStorage().observer;
    }

    /// @dev Sets the supply observer and permits it the current supply handle. Zero disables it. Setting the
    ///      current observer again is a no-op. Call it after {__ERC7984_init}: before that the supply handle is 0,
    ///      which this contract holds no rights on, so the permit reverts.
    function _setTotalSupplyObserver(address newObserver) internal virtual {
        ERC7984TotalSupplyObserverStorage storage $ = _getERC7984TotalSupplyObserverStorage();
        address oldObserver = $.observer;
        if (oldObserver == newObserver) return;

        $.observer = newObserver;
        if (newObserver != address(0)) MpcCore.permit(_totalSupply(), newObserver);
        emit TotalSupplyObserverSet(oldObserver, newObserver);
    }

    /// @dev After a mint or burn, permits the new supply handle to the observer.
    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        virtual
        override
        returns (gtUint256 transferred)
    {
        transferred = super._update(from, to, amount, bypassRestrictions);

        if (from == address(0) || to == address(0)) {
            address observer = totalSupplyObserver();
            if (observer != address(0)) MpcCore.permit(_totalSupply(), observer);
        }
    }

    function _getERC7984TotalSupplyObserverStorage()
        private
        pure
        returns (ERC7984TotalSupplyObserverStorage storage $)
    {
        assembly {
            $.slot := ERC7984_TOTAL_SUPPLY_OBSERVER_STORAGE_LOCATION
        }
    }
}
