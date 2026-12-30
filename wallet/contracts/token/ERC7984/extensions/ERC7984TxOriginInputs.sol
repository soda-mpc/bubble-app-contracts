// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC7984} from "../ERC7984.sol";

/// @title ERC7984TxOriginInputs
/// @notice Lets an EOA spend its own on-chain encrypted input through a contract it calls, such as its Safe.
/// @dev A Soda ciphertext is encrypted under an EOA's key, and the MPC handler accepts it when `tx.origin` is that
///      EOA. A Safe is `msg.sender` but has no key of its own, so under the core's caller-only rule it cannot use an
///      `itUint256`. This extension also accepts those owned by `tx.origin`. A Safe does not need it for inputs
///      validated off-chain, which any token accepts (see {ERC7984-_validateEncryptedInput}): prefer those.
///
///      The input only sets an amount: balances are still debited from `msg.sender` or an operator's holder. An EOA
///      that uses this extension must call only contracts it trusts.
///
///      Direct calls only: on an ERC-2771 forwarded call (`_msgSender() != msg.sender`) `tx.origin` is the relayer,
///      so the input must be the signer's own. With `ERC7984Gasless`, use a dedicated relayer EOA that never encrypts
///      inputs.
///
///      A smart account can also spend its owner's inputs without this extension, by validating them itself (as the
///      caller, in a DELEGATECALL) and passing the token a handle it permitted to it.
abstract contract ERC7984TxOriginInputs is ERC7984 {
    function _isAuthorizedInputOwner(address owner) internal view virtual override returns (bool) {
        return (owner == tx.origin && _msgSender() == msg.sender) || super._isAuthorizedInputOwner(owner);
    }
}
