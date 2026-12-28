// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC7984} from "./token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "./token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ERC7984ERC20WrapperDenylist} from "./token/ERC7984/extensions/ERC7984ERC20WrapperDenylist.sol";
import {ERC7984ERC20WrapperPausable} from "./token/ERC7984/extensions/ERC7984ERC20WrapperPausable.sol";
import {ERC7984Gasless} from "./token/ERC7984/extensions/ERC7984Gasless.sol";

/// @title ConfidentialERC20Wrapper
/// @notice ERC-7984 confidential token (https://eips.ethereum.org/EIPS/eip-7984) that wraps one ERC-20 1:1, with a
///         denylist, pausing and gasless calls. Deployed behind a UUPS proxy, usually by
///         {ConfidentialERC20WrapperFactory} together with its forwarder and its note pool.
/// @dev Roles:
///      - **Owner** (`Ownable2Step`): upgrades; blocks and unblocks accounts; sets the underlying's blacklist getter;
///        sets the pauser; unpauses; sets the trusted forwarder and the contract URI. Ownership cannot be renounced:
///        unpausing, unblocking and upgrading have no other path. The owner is trusted with balances: it chooses the
///        implementation and the forwarder, which names the caller of the calls it forwards.
///      - **Pauser**: can only pause. Zero disables pausing.
///      - **Trusted forwarder** ({ERC7984Forwarder}): runs a holder's signed calls as that holder, so a relayer pays
///        the gas (see {ERC7984Gasless}). Every owner function refuses forwarded calls, so an admin action always
///        needs the owner's own transaction.
///
///      While paused, no balance changes (transfers, wraps, unwrap requests). Blocked accounts (this token's list or
///      the underlying's blacklist) cannot send, receive, wrap, unwrap or act as operators. An unwrap callback that
///      lands while paused, or while the holder or the recipient is blocked, parks the payout; the recipient can
///      claim it once the hold is lifted.
contract ConfidentialERC20Wrapper is
    ERC7984ERC20WrapperDenylist,
    ERC7984ERC20WrapperPausable,
    ERC7984Gasless,
    UUPSUpgradeable,
    Ownable2StepUpgradeable
{
    /// @notice Settings of a new token.
    /// @param underlying The ERC-20 to wrap 1:1. Fee-on-transfer and rebasing tokens are not supported.
    /// @param name Token name.
    /// @param symbol Token symbol.
    /// @param contractURI ERC-7572 contract metadata URI; may be empty.
    /// @param owner The admin. Cannot be zero.
    /// @param pauser The account allowed to pause; zero disables pausing.
    /// @param underlyingDenyListSelector The underlying's `(address) -> bool` blacklist getter, e.g. `0xfe575a87`
    ///        (USDC `isBlacklisted`) or `0x59bf1abe` (USDT `getBlackListStatus`); zero for none.
    struct Config {
        IERC20 underlying;
        string name;
        string symbol;
        string contractURI;
        address owner;
        address pauser;
        bytes4 underlyingDenyListSelector;
    }

    /// @dev Renouncing ownership would leave unpausing, unblocking and upgrades without an owner.
    error ConfidentialERC20WrapperRenounceOwnershipDisabled();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets up the token behind its proxy.
    /// @param config The token's settings.
    /// @param forwarder_ The trusted forwarder: an {ERC7984Forwarder} bound to this proxy, or zero for none.
    function initialize(Config calldata config, address forwarder_) external initializer {
        __ERC7984_init(config.name, config.symbol, config.contractURI);
        __ERC7984ERC20Wrapper_init(config.underlying);
        __ERC7984ERC20WrapperDenylist_init(new address[](0), config.underlyingDenyListSelector);
        __ERC7984Pausable_init(config.pauser);
        __Ownable_init(config.owner);
        if (forwarder_ != address(0)) _setTrustedForwarder(forwarder_);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------

    function blockUser(address user) external onlyOwner {
        _blockUser(user);
    }

    function unblockUser(address user) external onlyOwner {
        _unblockUser(user);
    }

    /// @notice Sets the underlying's blacklist getter; zero turns the check off.
    function setUnderlyingDenyListSelector(bytes4 selector) external onlyOwner {
        _setUnderlyingDenyListSelector(selector);
    }

    /// @notice Sets the account allowed to pause; zero disables pausing.
    function setPauser(address pauser_) external onlyOwner {
        _setPauser(pauser_);
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Sets the trusted forwarder: an {ERC7984Forwarder} bound to this token, or zero to turn gasless calls
    ///         off.
    function setTrustedForwarder(address forwarder) external onlyOwner {
        _setTrustedForwarder(forwarder);
    }

    function setContractURI(string calldata contractURI_) external onlyOwner {
        _setContractURI(contractURI_);
    }

    /// @notice Disabled; see {ConfidentialERC20WrapperRenounceOwnershipDisabled}.
    function renounceOwnership() public view override onlyOwner {
        revert ConfidentialERC20WrapperRenounceOwnershipDisabled();
    }

    /// @dev Owner functions refuse forwarded calls: `Ownable` reads {_msgSender}.
    function _checkOwner() internal view override {
        _requireNotForwarded();
        super._checkOwner();
    }

    /// @dev Accepting ownership checks the pending owner without {_checkOwner}.
    function acceptOwnership() public override {
        _requireNotForwarded();
        super.acceptOwnership();
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    // ---------------------------------------------------------------------------------------------
    // Overrides the combination needs; each only calls `super`, so every mixin's checks and holds run
    // ---------------------------------------------------------------------------------------------

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        override(ERC7984, ERC7984ERC20WrapperDenylist, ERC7984ERC20WrapperPausable)
        returns (gtUint256)
    {
        return super._update(from, to, amount, bypassRestrictions);
    }

    function _isUnwrapPayoutAllowed(address holder, address receiver)
        internal
        view
        override(ERC7984ERC20WrapperDenylist, ERC7984ERC20WrapperPausable)
        returns (bool)
    {
        return super._isUnwrapPayoutAllowed(holder, receiver);
    }

    function _setOperator(address holder, address operator, uint48 until)
        internal
        override(ERC7984, ERC7984ERC20WrapperDenylist)
    {
        super._setOperator(holder, operator, until);
    }

    function _unwrap(address from, address to, gtUint256 amount)
        internal
        override(ERC7984ERC20Wrapper, ERC7984ERC20WrapperDenylist)
        returns (bytes32)
    {
        return super._unwrap(from, to, amount);
    }

    function onTransferReceived(address operator, address from, uint256 amount, bytes calldata data)
        public
        override(ERC7984ERC20Wrapper, ERC7984ERC20WrapperDenylist)
        returns (bytes4)
    {
        return super.onTransferReceived(operator, from, amount, data);
    }

    function decimals() public view override(ERC7984, ERC7984ERC20Wrapper, ERC7984ERC20WrapperPausable) returns (uint8) {
        return super.decimals();
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC7984, ERC7984ERC20Wrapper, ERC7984ERC20WrapperPausable)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }

    function _requireSenderPermitted(bytes32 amount)
        internal
        view
        override(ERC7984, ERC7984Gasless)
        returns (gtUint256)
    {
        return super._requireSenderPermitted(amount);
    }

    function _msgSender() internal view override(ContextUpgradeable, ERC7984Gasless) returns (address) {
        return super._msgSender();
    }

    function _msgData() internal view override(ContextUpgradeable, ERC7984Gasless) returns (bytes calldata) {
        return super._msgData();
    }

    function _contextSuffixLength() internal view override(ContextUpgradeable, ERC7984Gasless) returns (uint256) {
        return super._contextSuffixLength();
    }
}
