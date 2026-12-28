// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title IERC7984Forwarder
/// @notice ERC-2771 forwarder bound to one target contract (an ERC-7984 token or note pool). A relayer submits a
///         user's EIP-712 authorization, and the forwarder calls the target as that user, so the user needs no gas.
interface IERC7984Forwarder {
    /// @dev `from`'s authorization `nonce` ran.
    event AuthorizationExecuted(address indexed from, bytes32 indexed nonce);

    /// @dev `from` cancelled its unused authorization `nonce`.
    event AuthorizationCanceled(address indexed from, bytes32 indexed nonce);

    /// @dev `from` cannot authorize: the zero address, the target or the forwarder.
    error ERC7984ForwarderInvalidSigner(address from);

    /// @dev The authorization carries no calldata.
    error ERC7984ForwarderEmptyData();

    /// @dev The authorization is valid only after `validAfter`.
    error ERC7984ForwarderNotYetValid(uint256 validAfter);

    /// @dev The authorization expired at `validBefore`.
    error ERC7984ForwarderExpired(uint256 validBefore);

    /// @dev `from`'s authorization `nonce` ran or was cancelled already.
    error ERC7984ForwarderNonceUsed(address from, bytes32 nonce);

    /// @dev The signature is not `from`'s.
    error ERC7984ForwarderInvalidSignature(address from);

    /// @dev The target does not trust this forwarder, so a forwarded call would run as the forwarder.
    error ERC7984ForwarderUntrusted(address target);

    /// @dev The forwarder was deployed for the zero address.
    error ERC7984ForwarderZeroTarget();

    /// @dev The forwarder was deployed with an empty EIP-712 domain name.
    error ERC7984ForwarderEmptyName();

    /// @notice The EIP-712 type a user signs to have `data` run on the target as `from`.
    function EXECUTE_WITH_AUTHORIZATION_TYPEHASH() external view returns (bytes32);

    /// @notice The EIP-712 type a user signs to cancel an unused authorization.
    function CANCEL_AUTHORIZATION_TYPEHASH() external view returns (bytes32);

    /// @notice The contract this forwarder calls.
    function targetContract() external view returns (address);

    /// @notice Whether `from`'s authorization `nonce` ran or was cancelled.
    function authorizationUsed(address from, bytes32 nonce) external view returns (bool);

    /// @notice The EIP-712 domain separator users sign under.
    function domainSeparator() external view returns (bytes32);

    /// @notice Runs `data` on the target as `from`, after `from`'s GCACL insert grant if one is given.
    function executeWithAuthorization(
        address from,
        bytes calldata data,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature,
        uint256 insertNonce,
        bytes calldata insertSignature
    ) external returns (bytes memory);

    /// @notice Cancels an unused authorization of the caller.
    function cancelAuthorization(bytes32 nonce) external;

    /// @notice Cancels an unused authorization of `from`, who signed the cancellation; anyone may submit it.
    function cancelAuthorizationWithSig(address from, bytes32 nonce, bytes calldata signature) external;
}
