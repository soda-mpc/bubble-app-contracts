// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

/// @title IERC7984 - Confidential Fungible Token
/// @notice Interface of https://eips.ethereum.org/EIPS/eip-7984. ERC-165 interface id `0x4958f2a4`.
/// @dev Amounts are `bytes32` pointers to encrypted values. On Soda a pointer is a `gtUint256` handle
///      (`bytes32(gtUint256.unwrap(handle))`). Decrypting one needs a GCACL permit for the reader.
///
///      Function pairs that differ only by a trailing `bytes data` argument split as follows:
///      - without `data`: `amount` is an existing handle the caller holds GCACL rights on. The token needs rights
///        on it too: a contract passing a handle it computed first runs `MpcCore.permitTransient(handle, token)`;
///      - with `data`: `amount` and `data` carry a fresh encrypted input. The encoding is implementation
///        specific; see the implementing contract. A contract must not pass on an input it took from its own
///        caller: it verifies the input itself, then passes the handle.
interface IERC7984 is IERC165 {
    /// @dev Emitted when `holder` lets `operator` move any amount of its tokens until timestamp `until`.
    event OperatorSet(address indexed holder, address indexed operator, uint48 until);

    /// @dev Emitted on every balance change, zero-value transfers included. `from` is zero on mint, `to` on burn.
    event ConfidentialTransfer(address indexed from, address indexed to, bytes32 indexed amount);

    /// @dev Emitted when the pointer `handle` is publicly disclosed to equal `amount`.
    event AmountDisclosed(bytes32 indexed handle, uint256 amount);

    function name() external view returns (string memory);

    function symbol() external view returns (string memory);

    function decimals() external view returns (uint8);

    /// @dev See https://eips.ethereum.org/EIPS/eip-7572.
    function contractURI() external view returns (string memory);

    function confidentialTotalSupply() external view returns (bytes32);

    function confidentialBalanceOf(address account) external view returns (bytes32);

    /// @dev True if `spender` may move `holder`'s tokens. A holder is always its own operator.
    function isOperator(address holder, address spender) external view returns (bool);

    /// @dev Lets `operator` move any amount of the caller's tokens until timestamp `until` (inclusive).
    function setOperator(address operator, uint48 until) external;

    /// @dev Transfers the handle `amount`. Returns a handle to the amount actually transferred.
    function confidentialTransfer(address to, bytes32 amount) external returns (bytes32);

    /// @dev Transfers the encrypted input (`amount`, `data`). Returns a handle to the amount actually transferred.
    function confidentialTransfer(address to, bytes32 amount, bytes calldata data) external returns (bytes32);

    /// @dev Like {confidentialTransfer-address-bytes32} on behalf of `from`. Reverts unless the caller is an
    ///      operator of `from`.
    function confidentialTransferFrom(address from, address to, bytes32 amount) external returns (bytes32);

    /// @dev Like {confidentialTransfer-address-bytes32-bytes} on behalf of `from`. Reverts unless the caller is an
    ///      operator of `from`.
    function confidentialTransferFrom(address from, address to, bytes32 amount, bytes calldata data)
        external
        returns (bytes32);

    /// @dev Like {confidentialTransfer-address-bytes32}, then calls
    ///      {IERC7984Receiver-onConfidentialTransferReceived} on `to` with `callData`.
    function confidentialTransferAndCall(address to, bytes32 amount, bytes calldata callData)
        external
        returns (bytes32);

    /// @dev Like {confidentialTransfer-address-bytes32-bytes}, then calls
    ///      {IERC7984Receiver-onConfidentialTransferReceived} on `to` with `callData`.
    function confidentialTransferAndCall(address to, bytes32 amount, bytes calldata data, bytes calldata callData)
        external
        returns (bytes32);

    /// @dev Like {confidentialTransferFrom-address-address-bytes32}, then calls
    ///      {IERC7984Receiver-onConfidentialTransferReceived} on `to` with `callData`.
    function confidentialTransferFromAndCall(address from, address to, bytes32 amount, bytes calldata callData)
        external
        returns (bytes32);

    /// @dev Like {confidentialTransferFrom-address-address-bytes32-bytes}, then calls
    ///      {IERC7984Receiver-onConfidentialTransferReceived} on `to` with `callData`.
    function confidentialTransferFromAndCall(
        address from,
        address to,
        bytes32 amount,
        bytes calldata data,
        bytes calldata callData
    ) external returns (bytes32);
}
