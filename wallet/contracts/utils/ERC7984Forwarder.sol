// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IERC7984Forwarder} from "../interfaces/IERC7984Forwarder.sol";

/// @dev What the forwarder calls on its target besides the forwarded calldata.
interface IERC7984GaslessTarget {
    function isTrustedForwarder(address forwarder) external view returns (bool);
    function consumeInsertGrant(uint256 insertNonce, bytes calldata insertSignature) external;
}

/// @title ERC7984Forwarder
/// @notice ERC-2771 forwarder for one target: an ERC-7984 token (`ERC7984Gasless`) or note pool
///         (`ERC7984NotePoolGasless`). A relayer submits a user's EIP-712 authorization; the forwarder checks it and
///         calls the target with `data` plus the signer appended, so the target runs the call as the signer. The
///         signer needs no gas.
/// @dev The authorization covers all of `data`: the amount, the recipient, any notes. A relayer can only submit it
///      as signed, delay it until `validBefore`, or not submit it. Each nonce runs once; a call that reverts leaves
///      it unused.
///
///      A call carrying an encrypted amount validates a ciphertext of the signer while the relayer is `tx.origin`,
///      which the MPC network allows only under the signer's GCACL insert grant for the target. The forwarder has the
///      target consume that grant right before the call. The grant works only for `from` and only on the target.
///
///      The forwarder holds no tokens and no MPC rights. It calls only a target that trusts it, since a target that
///      does not would see the forwarder, not the signer, as the caller.
contract ERC7984Forwarder is EIP712, IERC7984Forwarder {
    /// @inheritdoc IERC7984Forwarder
    bytes32 public constant EXECUTE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ExecuteWithAuthorization(address from,bytes data,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    /// @inheritdoc IERC7984Forwarder
    bytes32 public constant CANCEL_AUTHORIZATION_TYPEHASH =
        keccak256("CancelAuthorization(address authorizer,bytes32 nonce)");

    /// @inheritdoc IERC7984Forwarder
    address public immutable targetContract;

    /// @inheritdoc IERC7984Forwarder
    mapping(address from => mapping(bytes32 nonce => bool)) public authorizationUsed;

    /// @dev EIP-712 domain: `name_`, version "1", this forwarder as verifyingContract. Every forwarder serves one
    ///      target, so `name_` should name it (e.g. the token's name): a wallet shows it when the user signs, and
    ///      `data` is opaque bytes. Clients can read the domain with ERC-5267 `eip712Domain()`.
    constructor(address target_, string memory name_) EIP712(name_, "1") {
        if (target_ == address(0)) revert ERC7984ForwarderZeroTarget();
        if (bytes(name_).length == 0) revert ERC7984ForwarderEmptyName();
        targetContract = target_;
    }

    /// @inheritdoc IERC7984Forwarder
    /// @dev `insertSignature` is optional; it is needed whenever `data` carries ciphertexts. Reverts, and leaves
    ///      the nonce unused, if the target call reverts. Returns the target call's return data.
    function executeWithAuthorization(
        address from,
        bytes calldata data,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature,
        uint256 insertNonce,
        bytes calldata insertSignature
    ) external returns (bytes memory) {
        // Neither contract signs. Rejecting them anyway keeps a later EIP-1271 implementation from authorizing a
        // call as the target or as this forwarder.
        if (from == address(0) || from == targetContract || from == address(this)) {
            revert ERC7984ForwarderInvalidSigner(from);
        }
        if (data.length < 4) revert ERC7984ForwarderEmptyData();
        if (block.timestamp <= validAfter) revert ERC7984ForwarderNotYetValid(validAfter);
        if (block.timestamp >= validBefore) revert ERC7984ForwarderExpired(validBefore);
        if (authorizationUsed[from][nonce]) revert ERC7984ForwarderNonceUsed(from, nonce);

        bytes32 structHash = keccak256(
            abi.encode(EXECUTE_WITH_AUTHORIZATION_TYPEHASH, from, keccak256(data), validAfter, validBefore, nonce)
        );
        if (!SignatureChecker.isValidSignatureNow(from, _hashTypedDataV4(structHash), signature)) {
            revert ERC7984ForwarderInvalidSignature(from);
        }
        if (!IERC7984GaslessTarget(targetContract).isTrustedForwarder(address(this))) {
            revert ERC7984ForwarderUntrusted(targetContract);
        }
        authorizationUsed[from][nonce] = true;

        if (insertSignature.length != 0) {
            _call(from, abi.encodeCall(IERC7984GaslessTarget.consumeInsertGrant, (insertNonce, insertSignature)));
        }
        bytes memory ret = _call(from, data);

        emit AuthorizationExecuted(from, nonce);
        return ret;
    }

    /// @inheritdoc IERC7984Forwarder
    function cancelAuthorization(bytes32 nonce) external {
        _cancel(msg.sender, nonce);
    }

    /// @inheritdoc IERC7984Forwarder
    /// @dev Lets an account with no gas revoke an authorization it handed to a relayer.
    function cancelAuthorizationWithSig(address from, bytes32 nonce, bytes calldata signature) external {
        if (from == address(0)) revert ERC7984ForwarderInvalidSigner(from);
        bytes32 structHash = keccak256(abi.encode(CANCEL_AUTHORIZATION_TYPEHASH, from, nonce));
        if (!SignatureChecker.isValidSignatureNow(from, _hashTypedDataV4(structHash), signature)) {
            revert ERC7984ForwarderInvalidSignature(from);
        }
        _cancel(from, nonce);
    }

    /// @inheritdoc IERC7984Forwarder
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _cancel(address from, bytes32 nonce) private {
        if (authorizationUsed[from][nonce]) revert ERC7984ForwarderNonceUsed(from, nonce);
        authorizationUsed[from][nonce] = true;
        emit AuthorizationCanceled(from, nonce);
    }

    /// @dev ERC-2771 call: `from` appended to the calldata. A revert bubbles up with the target's error.
    function _call(address from, bytes memory data) private returns (bytes memory ret) {
        bool ok;
        (ok, ret) = targetContract.call(abi.encodePacked(data, from));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
