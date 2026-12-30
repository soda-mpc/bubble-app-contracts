// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984} from "../ERC7984.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC7984ForwarderContext} from "../../../utils/ERC7984ForwarderContext.sol";

/// @title ERC7984Gasless
/// @notice Lets a relayer pay a holder's gas. A trusted {ERC7984Forwarder} checks the holder's EIP-712 authorization and
///         calls the token with the holder appended to the calldata (ERC-2771); the call then runs as that holder.
///         An EOA can transfer, set operators and unwrap without ever holding gas.
/// @dev What a forwarded call can do, as the signer:
///      - the encrypted-input overloads: the input must be the signer's own (never `tx.origin`'s, which is the
///        relayer). An input validated off-chain for the signer needs nothing more. The MPC network accepts an
///        `itUint256` while the relayer is `tx.origin` only under the signer's GCACL insert grant, which the
///        forwarder has the token consume through {consumeInsertGrant} right before the call;
///      - the handle overloads, for handles the signer holds persistent rights on and this token can already use
///        (any handle this token created: balances, transferred amounts). A forwarded call cannot carry the
///        signer's transient permit to this token, so a foreign handle reverts with
///        {ERC7984GaslessUnusableHandle};
///      - {setOperator}, which makes operator approval gasless too, and the extensions' user functions (wrap and
///        unwrap, disclosure requests, renouncing an observer role). A wrap pulls the underlying from the signer,
///        so the signer needs an allowance on it: `ERC7984ERC20Wrapper.wrapWithPermit` takes it as an EIP-2612
///        permit, so the signer needs no gas for an `approve` either.
///
///      Never as the signer: the checks that read `msg.sender` (the pauser, the underlying's ERC-1363 hook) see the
///      forwarder and fail. A concrete token's own admin paths must refuse forwarded calls too, so that an admin
///      action always needs the admin's own transaction. OpenZeppelin's access control reads {_msgSender}, so call
///      {_requireNotForwarded} first in each of:
///      - `_checkOwner` (`Ownable`: every `onlyOwner` function, `transferOwnership`, `renounceOwnership`);
///      - `acceptOwnership` (`Ownable2Step`), which checks the pending owner without `_checkOwner`;
///      - `_checkRole(bytes32)` (`AccessControl`: every `onlyRole` function, `grantRole`, `revokeRole`);
///      - `renounceRole` (`AccessControl`), which compares its confirmation with {_msgSender} without `_checkRole`;
///      - `acceptDefaultAdminTransfer` (`AccessControlDefaultAdminRules`), which checks the pending admin without
///        `_checkRole`;
///      - `_checkCanCall` (`AccessManaged`: every `restricted` function), which passes {_msgSender} to the manager;
///      - `_authorizeUpgrade` (UUPS), unless it is `onlyOwner` or `onlyRole`;
///      - any other path, OpenZeppelin's or the token's own, that authorizes by {_msgSender}.
///
///      The insert grant covers every ciphertext of the signer that this token validates until the transaction
///      ends. The token validates a ciphertext only through {_validateEncryptedInput}, whose owner check
///      ({_isAuthorizedInputOwner}) ties it to {_msgSender}: on any other call in the transaction (a receiver
///      callback, for one) the signer's inputs are refused. New entrypoints or extensions that validate a ciphertext
///      must keep that rule.
///
///      The relayer is `tx.origin` of every relayed transaction. Use a dedicated EOA for it, which only pays gas and
///      never encrypts inputs.
///
///      The forwarder, the insert grant and the ERC-2771 context come from {ERC7984ForwarderContext}. Concrete tokens
///      expose {_setTrustedForwarder} behind their own rule.
abstract contract ERC7984Gasless is ERC7984, ERC7984ForwarderContext {
    /// @dev This token holds no rights on `handle`, and a forwarded call cannot grant them.
    error ERC7984GaslessUnusableHandle(bytes32 handle);

    /// @dev On a forwarded call this token must already hold rights on the handle: the signer cannot permit it in
    ///      this transaction.
    function _requireSenderPermitted(bytes32 amount) internal view virtual override returns (gtUint256 value) {
        value = super._requireSenderPermitted(amount);
        if (_isForwarded() && !MpcCore.isPermitted(value, address(this))) revert ERC7984GaslessUnusableHandle(amount);
    }

    function _msgSender() internal view virtual override(ContextUpgradeable, ERC7984ForwarderContext) returns (address) {
        return super._msgSender();
    }

    function _msgData()
        internal
        view
        virtual
        override(ContextUpgradeable, ERC7984ForwarderContext)
        returns (bytes calldata)
    {
        return super._msgData();
    }

    function _contextSuffixLength()
        internal
        view
        virtual
        override(ContextUpgradeable, ERC7984ForwarderContext)
        returns (uint256)
    {
        return super._contextSuffixLength();
    }
}
