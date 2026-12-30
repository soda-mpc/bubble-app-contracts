// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC165Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/introspection/ERC165Upgradeable.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC7984} from "../../interfaces/IERC7984.sol";
import {IERC7984Receiver} from "../../interfaces/IERC7984Receiver.sol";

/// @title ERC7984
/// @notice Core ERC-7984 confidential fungible token on Soda MPC. Balances and the total supply are encrypted
///         256-bit values (`gtUint256`); transfers never reveal amounts.
/// @dev Implements https://eips.ethereum.org/EIPS/eip-7984 on Soda:
///      - Pointers are `gtUint256` handles passed as `bytes32`. Each handle is guarded by the GCACL: whoever
///        reads or spends one needs a permit on it.
///      - Encrypted inputs come in two forms (see {_validateEncryptedInput}): a Soda `itUint256` in `data`, named by
///        its hash, or the handle of a value Bubble validated off-chain, with the evaluators' signatures in `data`.
///      - Abstract and proxy-ready: state lives in an ERC-7201 namespace, set up by {__ERC7984_init}.
///
///      Only the standard is here. Supply management (`_mint`/`_burn` are internal), wrapping, disclosure,
///      ownership, upgrades and pausing belong to extensions and concrete tokens.
///
///      Failed transfers do not revert: an insufficient balance moves zero, which the returned handle and the
///      {ConfidentialTransfer} event both reflect, so onlookers cannot tell success from failure.
///
///      The caller is {_msgSender}, so an ERC-2771 extension (`ERC7984Gasless`) can run calls as the signer of a
///      forwarded request. Without one it is `msg.sender`.
abstract contract ERC7984 is Initializable, ContextUpgradeable, ERC165Upgradeable, IERC7984 {
    /// @custom:storage-location erc7201:bubble.storage.ERC7984
    struct ERC7984Storage {
        mapping(address holder => gtUint256) balances;
        mapping(address holder => mapping(address operator => uint48 until)) operators;
        gtUint256 totalSupply;
        /// @dev Encrypted zero, permitted to this contract. Stands in for never-written balances.
        gtUint256 zero;
        string name;
        string symbol;
        string contractURI;
    }

    // keccak256(abi.encode(uint256(keccak256("bubble.storage.ERC7984")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ERC7984_STORAGE_LOCATION =
        0x22a704971e57d01d7dc7d700718869de1cfb2a1a3ce29b31ae1ab93e7f084a00;

    /// @dev ERC-7572: the contract URI changed.
    event ContractURIUpdated();

    /// @dev `receiver` cannot receive tokens: the zero address, this token itself, or a contract whose receiver hook
    ///      reverted without a reason or did not answer with exactly one word.
    error ERC7984InvalidReceiver(address receiver);

    /// @dev `sender` cannot send tokens (the zero address).
    error ERC7984InvalidSender(address sender);

    /// @dev `spender` is not an operator of `holder`.
    error ERC7984UnauthorizedSpender(address holder, address spender);

    /// @dev `operator` cannot be set (the zero address or the holder itself).
    error ERC7984InvalidOperator(address operator);

    /// @dev `user` holds no GCACL rights on the handle `amount`. Use the variant that takes an encrypted input.
    error ERC7984UnauthorizedUseOfEncryptedAmount(bytes32 amount, address user);

    /// @dev `amount` is neither `keccak256(data)` nor the handle of a 256-bit value (see {_validateEncryptedInput}).
    error ERC7984InvalidEncryptedInput(bytes32 amount);

    /// @dev The encrypted input belongs to `owner`, who may not spend it in this call (see {_isAuthorizedInputOwner}).
    error ERC7984UnauthorizedInputOwner(address owner, address caller);

    function __ERC7984_init(string memory name_, string memory symbol_, string memory contractURI_)
        internal
        onlyInitializing
    {
        __ERC7984_init_unchained(name_, symbol_, contractURI_);
    }

    function __ERC7984_init_unchained(string memory name_, string memory symbol_, string memory contractURI_)
        internal
        onlyInitializing
    {
        ERC7984Storage storage $ = _getERC7984Storage();
        $.name = name_;
        $.symbol = symbol_;
        $.contractURI = contractURI_;

        gtUint256 zero = MpcCore.setPublic256(0);
        MpcCore.permitThis(zero);
        $.zero = zero;
        $.totalSupply = zero;
    }

    // ---------------------------------------------------------------------------------------------
    // ERC-165 and metadata
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IERC165
    function supportsInterface(bytes4 interfaceId)
        public
        view
        virtual
        override(ERC165Upgradeable, IERC165)
        returns (bool)
    {
        return interfaceId == type(IERC7984).interfaceId || super.supportsInterface(interfaceId);
    }

    /// @inheritdoc IERC7984
    function name() public view virtual returns (string memory) {
        return _getERC7984Storage().name;
    }

    /// @inheritdoc IERC7984
    function symbol() public view virtual returns (string memory) {
        return _getERC7984Storage().symbol;
    }

    /// @inheritdoc IERC7984
    /// @dev Balances are 256-bit, so the ERC-20 default applies. A wrapper overrides this with the underlying's.
    function decimals() public view virtual returns (uint8) {
        return 18;
    }

    /// @inheritdoc IERC7984
    function contractURI() public view virtual returns (string memory) {
        return _getERC7984Storage().contractURI;
    }

    // ---------------------------------------------------------------------------------------------
    // Balances and operators
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IERC7984
    /// @dev Only this contract holds rights on the supply handle. Extensions decide who else may read it.
    function confidentialTotalSupply() public view virtual returns (bytes32) {
        return _toBytes32(_totalSupply());
    }

    /// @inheritdoc IERC7984
    /// @dev Zero if the balance was never written. Otherwise a handle that the account and this contract can
    ///      decrypt, which may encrypt 0 (e.g. after a transfer moved nothing to the account). Extensions may let
    ///      others read it through this contract's rights (e.g. `ERC7984Observers`).
    function confidentialBalanceOf(address account) public view virtual returns (bytes32) {
        return _toBytes32(_getERC7984Storage().balances[account]);
    }

    /// @inheritdoc IERC7984
    function isOperator(address holder, address spender) public view virtual returns (bool) {
        return holder == spender || block.timestamp <= _getERC7984Storage().operators[holder][spender];
    }

    /// @inheritdoc IERC7984
    /// @dev Pass `until = 0` to revoke. Operators get transient rights on the amounts they move.
    function setOperator(address operator, uint48 until) public virtual {
        _setOperator(_msgSender(), operator, until);
    }

    // ---------------------------------------------------------------------------------------------
    // Transfers
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IERC7984
    function confidentialTransfer(address to, bytes32 amount) public virtual returns (bytes32) {
        return _toBytes32(_transfer(_msgSender(), to, _requireSenderPermitted(amount)));
    }

    /// @inheritdoc IERC7984
    /// @dev `amount` and `data` take either form {_validateEncryptedInput} describes.
    function confidentialTransfer(address to, bytes32 amount, bytes calldata data) public virtual returns (bytes32) {
        return _toBytes32(_transfer(_msgSender(), to, _validateEncryptedInput(amount, data)));
    }

    /// @inheritdoc IERC7984
    function confidentialTransferFrom(address from, address to, bytes32 amount) public virtual returns (bytes32) {
        gtUint256 value = _requireSenderPermitted(amount);
        _requireOperator(from);
        return _toBytes32(_transferAsOperator(from, to, value));
    }

    /// @inheritdoc IERC7984
    /// @dev The encrypted input belongs to the caller (the operator), not to `from`.
    function confidentialTransferFrom(address from, address to, bytes32 amount, bytes calldata data)
        public
        virtual
        returns (bytes32)
    {
        _requireOperator(from);
        return _toBytes32(_transferAsOperator(from, to, _validateEncryptedInput(amount, data)));
    }

    /// @inheritdoc IERC7984
    function confidentialTransferAndCall(address to, bytes32 amount, bytes calldata callData)
        public
        virtual
        returns (bytes32)
    {
        return _toBytes32(_transferAndCall(_msgSender(), to, _requireSenderPermitted(amount), callData));
    }

    /// @inheritdoc IERC7984
    function confidentialTransferAndCall(address to, bytes32 amount, bytes calldata data, bytes calldata callData)
        public
        virtual
        returns (bytes32)
    {
        return _toBytes32(_transferAndCall(_msgSender(), to, _validateEncryptedInput(amount, data), callData));
    }

    /// @inheritdoc IERC7984
    function confidentialTransferFromAndCall(address from, address to, bytes32 amount, bytes calldata callData)
        public
        virtual
        returns (bytes32)
    {
        gtUint256 value = _requireSenderPermitted(amount);
        _requireOperator(from);
        return _toBytes32(_transferAndCall(from, to, value, callData));
    }

    /// @inheritdoc IERC7984
    function confidentialTransferFromAndCall(
        address from,
        address to,
        bytes32 amount,
        bytes calldata data,
        bytes calldata callData
    ) public virtual returns (bytes32) {
        _requireOperator(from);
        return _toBytes32(_transferAndCall(from, to, _validateEncryptedInput(amount, data), callData));
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: supply and balance changes
    // ---------------------------------------------------------------------------------------------

    /// @dev Creates up to `amount` for `to`. Mints zero if the supply would overflow.
    function _mint(address to, gtUint256 amount) internal returns (gtUint256 transferred) {
        if (to == address(0)) revert ERC7984InvalidReceiver(address(0));
        return _update(address(0), to, amount);
    }

    /// @dev Destroys `amount` of `from`'s tokens, or nothing if the balance does not cover it.
    function _burn(address from, gtUint256 amount) internal returns (gtUint256 transferred) {
        if (from == address(0)) revert ERC7984InvalidSender(address(0));
        return _update(from, address(0), amount);
    }

    /// @dev Moves `amount` from `from` to `to`, or nothing if `from`'s balance does not cover it.
    function _transfer(address from, address to, gtUint256 amount) internal returns (gtUint256 transferred) {
        if (from == address(0)) revert ERC7984InvalidSender(address(0));
        if (to == address(0)) revert ERC7984InvalidReceiver(address(0));
        return _update(from, to, amount);
    }

    /// @dev {_transfer} initiated by an operator: the operator also gets transient rights on the result.
    function _transferAsOperator(address from, address to, gtUint256 amount) private returns (gtUint256 transferred) {
        transferred = _transfer(from, to, amount);
        MpcCore.permitTransient(transferred, _msgSender());
    }

    /// @dev Transfers, then calls {IERC7984Receiver-onConfidentialTransferReceived} on a contract `to`. If the
    ///      receiver answers false the tokens are sent back, so the result is `sent - refund`. The caller gets
    ///      transient rights on it.
    ///
    ///      The refund is all or nothing.
    ///
    ///      `to` counts as a contract when it has code at call time. An EOA with an EIP-7702 delegation has code, so
    ///      the hook is called on its delegate and the transfer reverts if the delegate does not implement it; use
    ///      {confidentialTransfer} for such an account.
    function _transferAndCall(address from, address to, gtUint256 amount, bytes calldata callData)
        internal
        returns (gtUint256 transferred)
    {
        gtUint256 sent = _transfer(from, to, amount);

        if (to.code.length == 0) {
            MpcCore.permitTransient(sent, _msgSender());
            return sent;
        }

        gtBool success = _checkOnTransferReceived(_msgSender(), from, to, sent, callData);

        // mux(bit, a, b) returns b when bit is true: refund nothing on success, everything otherwise.
        // A zero handle means the receiver answered false.
        gtUint256 refundAmount =
            gtBool.unwrap(success) == 0 ? sent : MpcCore.mux(success, sent, _zero());
        gtUint256 refunded = _update(to, from, refundAmount, true);

        transferred = MpcCore.sub(sent, refunded);
        MpcCore.permitTransient(transferred, _msgSender());
    }

    /// @dev {_update} with `bypassRestrictions = false`. Override the four-argument variant to customise transfers.
    function _update(address from, address to, gtUint256 amount) internal returns (gtUint256 transferred) {
        return _update(from, to, amount, false);
    }

    /// @dev Moves up to `amount` from `from` to `to`, minting when `from` is zero and burning when `to` is zero.
    ///      Moves zero if `from` cannot cover `amount` (or a mint would overflow the supply). Emits
    ///      {ConfidentialTransfer} with what moved, and permits that handle to `from`, `to` and this contract.
    ///
    ///      `bypassRestrictions` is true for flows that must not be blocked, such as callback refunds. Restriction
    ///      extensions (pause, allow lists, ...) should let those through.
    ///
    ///      `amount` must already be usable by this contract, which needs its own GCACL rights on it: a validated
    ///      input, a handle this contract created, or a caller-supplied handle the caller permitted to this contract
    ///      (`MpcCore.permitTransient(handle, address(token))`). Checking the caller's rights is not enough.
    ///
    ///      Reverts with {ERC7984InvalidReceiver} if `to` is this token: no function can move a balance it holds.
    function _update(address from, address to, gtUint256 amount, bool /* bypassRestrictions */ )
        internal
        virtual
        returns (gtUint256 transferred)
    {
        if (to == address(this)) revert ERC7984InvalidReceiver(address(this));
        ERC7984Storage storage $ = _getERC7984Storage();
        gtUint256 zero = $.zero;

        if (from != address(0) && to != address(0)) {
            // Plain transfer. mux(bit, a, b) returns b when bit is true: on success, `amount` moved.
            if (from == to) {
                // A self-transfer changes nothing.
                transferred = MpcCore.mux(MpcCore.ge(_balanceOf(from), amount), zero, amount);
            } else {
                (gtUint256 newFrom, gtUint256 newTo, gtBool ok) =
                    MpcCore.transfer(_balanceOf(from), _balanceOf(to), amount);
                _setBalance(from, newFrom);
                _setBalance(to, newTo);
                transferred = MpcCore.mux(ok, zero, amount);
            }
        } else {
            // Mint and/or burn. The overflow bit is true when the checked op wrapped; mux then keeps the old value.
            if (from == address(0)) {
                gtUint256 supply = $.totalSupply;
                (gtBool overflow, gtUint256 sum) = MpcCore.checkedAddWithOverflowBit(supply, amount);
                transferred = MpcCore.mux(overflow, amount, zero);
                _setTotalSupply(MpcCore.mux(overflow, sum, supply));
            } else {
                gtUint256 balance = _balanceOf(from);
                (gtBool underflow, gtUint256 difference) = MpcCore.checkedSubWithOverflowBit(balance, amount);
                transferred = MpcCore.mux(underflow, amount, zero);
                _setBalance(from, MpcCore.mux(underflow, difference, balance));
            }

            if (to == address(0)) {
                // Cannot underflow: `transferred` is at most `from`'s balance, which is bounded by the supply.
                _setTotalSupply(MpcCore.sub($.totalSupply, transferred));
            } else {
                // Cannot overflow: every balance is bounded by the supply.
                _setBalance(to, MpcCore.add(_balanceOf(to), transferred));
            }
        }

        MpcCore.permitThis(transferred);
        if (from != address(0)) MpcCore.permit(transferred, from);
        if (to != address(0) && to != from) MpcCore.permit(transferred, to);
        emit ConfidentialTransfer(from, to, _toBytes32(transferred));
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: operators, metadata
    // ---------------------------------------------------------------------------------------------

    /// @dev A holder is always its own operator, so setting itself (or the zero address) reverts.
    function _setOperator(address holder, address operator, uint48 until) internal virtual {
        if (holder == operator || operator == address(0)) revert ERC7984InvalidOperator(operator);
        _getERC7984Storage().operators[holder][operator] = until;
        emit OperatorSet(holder, operator, until);
    }

    function _setContractURI(string memory contractURI_) internal virtual {
        _getERC7984Storage().contractURI = contractURI_;
        emit ContractURIUpdated();
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: input validation
    // ---------------------------------------------------------------------------------------------

    /// @dev Turns the encrypted input (`amount`, `data`) into a handle this contract can use. Two forms:
    ///      - on-chain: `data` is `abi.encode(itUint256)` and `amount` is `keccak256(data)`, so the pointer names the
    ///        input. The input's owner must pass {_isAuthorizedInputOwner};
    ///      - off-chain: `amount` is the handle Bubble's `ValidateCiphertext` returned for the caller ({_msgSender}) as
    ///        `account` and this token as `app`, and `data` is `abi.encode(bytes[])`, the evaluators' signatures over
    ///        it. The caller needs no Bubble key, so it can be a smart account such as a Safe. The handle proven is
    ///        the handle used.
    ///
    ///      Two rules for off-chain inputs:
    ///      - A contract must not pass on an input it took from its own caller. Its user validates the input with
    ///        that contract as `app`. The contract runs `MpcCore.verifyInput`, which ties the input to the user,
    ///        permits the handle to this token (`MpcCore.permitTransient`) and calls the overload without `data`.
    ///        A Safe's own transactions and an `ERC7984Forwarder` need none of this: each call is authorized by
    ///        signature and runs once. A Safe module that takes inputs from its callers does.
    ///      - An app should validate a new input for every call.
    function _validateEncryptedInput(bytes32 amount, bytes calldata data) internal virtual returns (gtUint256) {
        if (keccak256(data) == amount) {
            itUint256 memory input = abi.decode(data, (itUint256));
            if (!_isAuthorizedInputOwner(input.userAddress)) {
                revert ERC7984UnauthorizedInputOwner(input.userAddress, _msgSender());
            }
            return MpcCore.validateCiphertext(input);
        }

        // MpcCore checks the type too. Here, so that a mismatched on-chain input gets this token's own error.
        if (uint8(uint256(amount) >> 24) != uint8(MpcCore.MPC_TYPE.SUINT256_T)) revert ERC7984InvalidEncryptedInput(amount);
        // Not MpcCore.verifyInput: it names msg.sender, which is the forwarder on a forwarded call.
        return MpcCore.verifyInputForAccount(_toGtUint256(amount), _msgSender(), abi.decode(data, (bytes[])));
    }

    /// @dev Whether an on-chain input (`itUint256`) owned by `owner` may be spent in this call. The core accepts the
    ///      caller only. Extensions may widen it, e.g. `ERC7984TxOriginInputs`. Off-chain inputs do not come here:
    ///      they are always the caller's, so an extension that restricts inputs must override
    ///      {_validateEncryptedInput}.
    function _isAuthorizedInputOwner(address owner) internal view virtual returns (bool) {
        return owner == _msgSender();
    }

    /// @dev Reverts unless the caller ({_msgSender}) holds GCACL rights (persistent or transient) on the handle
    ///      `amount`.
    function _requireSenderPermitted(bytes32 amount) internal view virtual returns (gtUint256 value) {
        value = _toGtUint256(amount);
        address caller = _msgSender();
        if (!MpcCore.isPermitted(value, caller)) revert ERC7984UnauthorizedUseOfEncryptedAmount(amount, caller);
    }

    function _requireOperator(address from) private view {
        if (!isOperator(from, _msgSender())) revert ERC7984UnauthorizedSpender(from, _msgSender());
    }

    /// @dev Calls the receiver hook on contract `to` and returns its answer. Reverts with the hook's reason if it
    ///      reverts with one, and with {ERC7984InvalidReceiver} if it reverts without one or does not answer with
    ///      exactly one word (e.g. `to` has no hook but a fallback that accepts the call). Also reverts if `to`
    ///      answers with a handle it holds no rights on.
    function _checkOnTransferReceived(
        address operator,
        address from,
        address to,
        gtUint256 amount,
        bytes calldata callData
    ) private returns (gtBool) {
        bytes memory hookCall = abi.encodeCall(
            IERC7984Receiver.onConfidentialTransferReceived, (operator, from, _toBytes32(amount), callData)
        );
        bool ok;
        uint256 size;
        bytes32 retval;
        // Copy at most one word of a successful answer, so a large return cannot cost memory expansion here.
        assembly ("memory-safe") {
            ok := call(gas(), to, 0, add(hookCall, 0x20), mload(hookCall), 0x00, 0x20)
            size := returndatasize()
            retval := mload(0x00)
        }
        if (!ok) {
            if (size == 0) revert ERC7984InvalidReceiver(to);
            assembly ("memory-safe") {
                let ptr := mload(0x40)
                returndatacopy(ptr, 0, size)
                revert(ptr, size)
            }
        }
        if (size != 32) revert ERC7984InvalidReceiver(to);

        gtBool success = gtBool.wrap(uint256(retval));
        if (retval != bytes32(0) && !MpcCore.isPermitted(success, to)) {
            revert ERC7984UnauthorizedUseOfEncryptedAmount(retval, to);
        }
        return success;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: storage and handle helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev Balance handle of `account`, or the encrypted zero if it was never written.
    function _balanceOf(address account) internal view returns (gtUint256 balance) {
        ERC7984Storage storage $ = _getERC7984Storage();
        balance = $.balances[account];
        if (gtUint256.unwrap(balance) == 0) balance = $.zero;
    }

    /// @dev Total supply handle. Never zero after {__ERC7984_init}.
    function _totalSupply() internal view returns (gtUint256) {
        return _getERC7984Storage().totalSupply;
    }

    /// @dev The encrypted zero, permitted to this contract.
    function _zero() internal view returns (gtUint256) {
        return _getERC7984Storage().zero;
    }

    function _setBalance(address account, gtUint256 balance) private {
        _getERC7984Storage().balances[account] = balance;
        MpcCore.permitThis(balance);
        if (account != address(this)) MpcCore.permit(balance, account);
    }

    function _setTotalSupply(gtUint256 supply) private {
        _getERC7984Storage().totalSupply = supply;
        MpcCore.permitThis(supply);
    }

    /// @dev A `gtUint256` handle as the `bytes32` pointer the ERC-7984 ABI uses. Same 32-byte word; no code.
    function _toBytes32(gtUint256 handle) internal pure returns (bytes32) {
        return bytes32(gtUint256.unwrap(handle));
    }

    /// @dev Inverse of {_toBytes32}.
    function _toGtUint256(bytes32 pointer) internal pure returns (gtUint256) {
        return gtUint256.wrap(uint256(pointer));
    }

    function _getERC7984Storage() private pure returns (ERC7984Storage storage $) {
        assembly {
            $.slot := ERC7984_STORAGE_LOCATION
        }
    }
}
