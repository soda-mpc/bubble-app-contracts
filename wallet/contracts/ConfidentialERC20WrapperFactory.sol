// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC7984} from "./interfaces/IERC7984.sol";
import {ERC7984Forwarder} from "./utils/ERC7984Forwarder.sol";
import {ConfidentialERC20Wrapper} from "./ConfidentialERC20Wrapper.sol";
import {ConfidentialNotePool} from "./ConfidentialNotePool.sol";

/// @title ConfidentialERC20WrapperFactory
/// @notice Deploys, in one transaction, a {ConfidentialERC20Wrapper} for an ERC-20, its note pool
///         ({ConfidentialNotePool}), and an {ERC7984Forwarder} for each, and emits {ConfidentialTokenCreated} with
///         every address.
/// @dev The token and the pool are UUPS proxies of shared implementations. Each proxy is created uninitialized,
///      its forwarder is bound to it, and then it is initialized with that forwarder, all in the same transaction,
///      so nobody can initialize it first. The given owner owns both from the start: the factory never holds a role
///      on anything it deploys and keeps no state.
///
///      Anyone can call {createToken}. The event's `creator` tells deployments of a known account apart.
contract ConfidentialERC20WrapperFactory {
    /// @notice The contracts one {createToken} call deployed.
    struct Deployment {
        address token;
        address tokenForwarder;
        address pool;
        address poolForwarder;
    }

    /// @notice `creator` deployed `token`, wrapping `underlying`, with its forwarder, its note pool and the pool's
    ///         forwarder. `owner` owns the token and the pool.
    event ConfidentialTokenCreated(
        address indexed token,
        address indexed underlying,
        address indexed owner,
        address tokenForwarder,
        address pool,
        address poolForwarder,
        address creator
    );

    /// @dev `implementation` has no code.
    error ConfidentialERC20WrapperFactoryInvalidImplementation(address implementation);

    /// @dev `underlying` has no code.
    error ConfidentialERC20WrapperFactoryInvalidUnderlying(address underlying);

    /// @notice The {ConfidentialERC20Wrapper} implementation behind every token.
    address public immutable tokenImplementation;

    /// @notice The {ConfidentialNotePool} implementation behind every pool. Its minimum confirmation count applies
    ///         to every pool.
    address public immutable poolImplementation;

    constructor(address tokenImplementation_, address poolImplementation_) {
        if (tokenImplementation_.code.length == 0) {
            revert ConfidentialERC20WrapperFactoryInvalidImplementation(tokenImplementation_);
        }
        if (poolImplementation_.code.length == 0) {
            revert ConfidentialERC20WrapperFactoryInvalidImplementation(poolImplementation_);
        }
        tokenImplementation = tokenImplementation_;
        poolImplementation = poolImplementation_;
    }

    /// @notice Deploys a token for `config.underlying`, its note pool and their forwarders. `config.owner` owns the
    ///         token and the pool.
    /// @param config The token's settings (see {ConfidentialERC20Wrapper-Config}).
    /// @param noteConfirmations The pool's confirmation count; at least the pool implementation's minimum.
    /// @dev The token's forwarder signs under the token's name, and the pool's under the name followed by
    ///      " Note Pool", so a wallet shows which one the user authorizes.
    function createToken(ConfidentialERC20Wrapper.Config calldata config, uint32 noteConfirmations)
        external
        returns (Deployment memory d)
    {
        if (address(config.underlying).code.length == 0) {
            revert ConfidentialERC20WrapperFactoryInvalidUnderlying(address(config.underlying));
        }

        d.token = address(new ERC1967Proxy(tokenImplementation, ""));
        d.tokenForwarder = address(new ERC7984Forwarder(d.token, config.name));
        ConfidentialERC20Wrapper(d.token).initialize(config, d.tokenForwarder);

        d.pool = address(new ERC1967Proxy(poolImplementation, ""));
        d.poolForwarder = address(new ERC7984Forwarder(d.pool, string.concat(config.name, " Note Pool")));
        ConfidentialNotePool(d.pool).initialize(IERC7984(d.token), config.owner, noteConfirmations, d.poolForwarder);

        emit ConfidentialTokenCreated(
            d.token, address(config.underlying), config.owner, d.tokenForwarder, d.pool, d.poolForwarder, msg.sender
        );
    }
}
