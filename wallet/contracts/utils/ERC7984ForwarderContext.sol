// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {IERC7984Forwarder} from "../interfaces/IERC7984Forwarder.sol";

/// @title ERC7984ForwarderContext
/// @notice ERC-2771 context for a contract that trusts one {ERC7984Forwarder}: calls from that forwarder run as the
///         signer it appends to the calldata. Shared by `ERC7984Gasless` (tokens) and `ERC7984NotePoolGasless`.
/// @dev Provides:
///      - the trusted forwarder ({trustedForwarder}, {_setTrustedForwarder}), which must be bound to this contract;
///      - {consumeInsertGrant}, which only the forwarder calls, right before the call it relays. It grants this
///        contract the signer's GCACL insert permission for the rest of the transaction, so the MPC network accepts
///        the signer's ciphertexts while the relayer is `tx.origin`;
///      - {_msgSender}, {_msgData} and {_contextSuffixLength} for forwarded calls;
///      - {_requireNotForwarded}, for admin paths: an admin action must always need the admin's own transaction.
///
///      The insert grant covers every ciphertext of the signer that this contract validates until the transaction
///      ends. An inheriting contract must validate a ciphertext only where its owner is tied to {_msgSender}, so
///      that only a call the signer authorized can use the grant.
abstract contract ERC7984ForwarderContext is ContextUpgradeable {
    /// @custom:storage-location erc7201:bubble.storage.ERC7984ForwarderContext
    struct ERC7984ForwarderContextStorage {
        address trustedForwarder;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984ForwarderContext")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_FORWARDER_CONTEXT_STORAGE_LOCATION =
        0x17ea9851ad1cd449197f69a16c1e235b6b47550fb3aa34d68f9f6b69c4728c00;

    /// @dev The trusted forwarder changed from `previous` to `forwarder` (zero: gasless calls off).
    event TrustedForwarderUpdated(address indexed previous, address indexed forwarder);

    /// @dev `forwarder` cannot be trusted: this contract, an account without code, or a forwarder bound elsewhere.
    error ERC7984ForwarderContextInvalidForwarder(address forwarder);

    /// @dev Only the trusted forwarder may call this.
    error ERC7984ForwarderContextOnlyForwarder();

    /// @dev This function needs the caller's own transaction, never a forwarded call.
    error ERC7984ForwarderContextForwardedCall();

    // ---------------------------------------------------------------------------------------------
    // Forwarder
    // ---------------------------------------------------------------------------------------------

    /// @notice The forwarder whose calls carry their signer in the last 20 bytes of calldata. Zero if none.
    function trustedForwarder() public view virtual returns (address) {
        return _getERC7984ForwarderContextStorage().trustedForwarder;
    }

    /// @notice Whether `forwarder` is the trusted forwarder.
    function isTrustedForwarder(address forwarder) public view virtual returns (bool) {
        return forwarder != address(0) && forwarder == trustedForwarder();
    }

    /// @notice Grants this contract, for the rest of the transaction, the signer's GCACL insert permission, so it can
    ///         validate the signer's ciphertexts while a relayer is `tx.origin`.
    /// @dev Only the trusted forwarder calls it, right before the call it relays. GCACL checks the signature and the
    ///      signer's nonce.
    function consumeInsertGrant(uint256 insertNonce, bytes calldata insertSignature) external virtual {
        if (!_isForwarded()) revert ERC7984ForwarderContextOnlyForwarder();
        MpcCore.transientInsertPermission(_msgSender(), insertNonce, insertSignature);
    }

    /// @dev Sets the trusted forwarder, or turns gasless calls off with zero. `forwarder` must be bound to this
    ///      contract. It is trusted to name any address as the caller of the calls it forwards. Inheriting contracts
    ///      must expose this behind their own admin rule.
    function _setTrustedForwarder(address forwarder) internal virtual {
        if (forwarder != address(0)) {
            if (
                forwarder == address(this) || forwarder.code.length == 0
                    || IERC7984Forwarder(forwarder).targetContract() != address(this)
            ) revert ERC7984ForwarderContextInvalidForwarder(forwarder);
        }
        ERC7984ForwarderContextStorage storage $ = _getERC7984ForwarderContextStorage();
        emit TrustedForwarderUpdated($.trustedForwarder, forwarder);
        $.trustedForwarder = forwarder;
    }

    /// @dev Reverts on a forwarded call. For admin paths that read {_msgSender}.
    function _requireNotForwarded() internal view virtual {
        if (_isForwarded()) revert ERC7984ForwarderContextForwardedCall();
    }

    // ---------------------------------------------------------------------------------------------
    // ERC-2771 context
    // ---------------------------------------------------------------------------------------------

    /// @dev Whether this call came from the trusted forwarder, with a signer appended.
    function _isForwarded() internal view virtual returns (bool) {
        return isTrustedForwarder(msg.sender) && msg.data.length >= 20;
    }

    /// @dev The signer of a forwarded call; `msg.sender` otherwise.
    function _msgSender() internal view virtual override returns (address) {
        if (_isForwarded()) return address(bytes20(msg.data[msg.data.length - 20:]));
        return super._msgSender();
    }

    /// @dev The calldata without the appended signer on a forwarded call.
    function _msgData() internal view virtual override returns (bytes calldata) {
        if (_isForwarded()) return msg.data[:msg.data.length - 20];
        return super._msgData();
    }

    function _contextSuffixLength() internal view virtual override returns (uint256) {
        return 20;
    }

    function _getERC7984ForwarderContextStorage() private pure returns (ERC7984ForwarderContextStorage storage $) {
        assembly {
            $.slot := ERC7984_FORWARDER_CONTEXT_STORAGE_LOCATION
        }
    }
}
