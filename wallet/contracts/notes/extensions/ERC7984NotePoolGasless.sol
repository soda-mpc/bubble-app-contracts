// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC7984NotePool} from "../ERC7984NotePool.sol";
import {ERC7984ForwarderContext} from "../../utils/ERC7984ForwarderContext.sol";

/// @title ERC7984NotePoolGasless
/// @notice Lets a relayer pay the gas of a note pool user. A trusted {ERC7984Forwarder} checks the user's
///         EIP-712 authorization and calls the pool with the user appended to the calldata (ERC-2771); every
///         function then runs as that user. A note can be spent, split or redeemed from an account that never held
///         any gas, so no funding transaction links it to anyone. The relayer sends the transaction, which names the
///         account, so for an anonymous payment use a relayer unrelated to the sender.
/// @dev What a forwarded call can do:
///      - deposits, spends and redeems, as the signer: its notes must be burned for the signer and its amount
///        encrypted by the signer, exactly as on a direct call. Burning is an off-chain request the signer signs,
///        so it needs no gas either;
///      - {consumeInsertGrant}, which only the forwarder calls, right before the call it relays. The MPC network
///        accepts the signer's encrypted amount while the relayer is `tx.origin` only under that grant. A
///        {merge}, which takes no amount, needs none;
///      - nothing an owner does: upgrades, ownership changes, surplus recovery and the confirmation count refuse
///        forwarded calls, so they always need the owner's own transaction.
///
///      The deposit hook is unaffected: it checks `msg.sender`, which on a forwarded call is the forwarder, not the
///      asset.
///
///      The insert grant covers every ciphertext of the signer that the pool validates until the transaction ends.
///      The pool validates a ciphertext only through {_validateAmount}, which ties its owner to {_msgSender}, so only
///      a call the signer authorized can use the grant. New entrypoints that validate a ciphertext must keep that
///      rule.
///
///      The forwarder, the insert grant and the ERC-2771 context come from {ERC7984ForwarderContext}. Concrete pools
///      expose {_setTrustedForwarder} behind their own rule; {ERC7984NotePoolGaslessMock} uses the owner.
abstract contract ERC7984NotePoolGasless is ERC7984NotePool, ERC7984ForwarderContext {
    // ---------------------------------------------------------------------------------------------
    // Owner functions refuse forwarded calls
    // ---------------------------------------------------------------------------------------------

    /// @dev Covers every `onlyOwner` function: upgrades, ownership transfer and renouncing, surplus recovery, the
    ///      confirmation count.
    function _checkOwner() internal view virtual override {
        _requireNotForwarded();
        super._checkOwner();
    }

    /// @dev Accepting ownership is an owner function too.
    function acceptOwnership() public virtual override {
        _requireNotForwarded();
        super.acceptOwnership();
    }

    // ---------------------------------------------------------------------------------------------
    // ERC-2771 context
    // ---------------------------------------------------------------------------------------------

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
