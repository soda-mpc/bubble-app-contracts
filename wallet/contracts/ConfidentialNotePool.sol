// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC7984} from "./interfaces/IERC7984.sol";
import {ERC7984NotePool} from "./notes/ERC7984NotePool.sol";
import {ERC7984NotePoolGasless} from "./notes/extensions/ERC7984NotePoolGasless.sol";

/// @title ConfidentialNotePool
/// @notice Gasless note pool for one ERC-7984 token, deployed behind a UUPS proxy, usually by
///         {ConfidentialERC20WrapperFactory} together with its token and forwarders.
/// @dev The owner upgrades the pool, recovers surplus, sets the confirmation count and the trusted forwarder. Every
///      owner function refuses forwarded calls (see {ERC7984NotePoolGasless}).
contract ConfidentialNotePool is ERC7984NotePoolGasless {
    /// @param minNoteConfirmations_ See {ERC7984NotePool-constructor}.
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(uint32 minNoteConfirmations_) ERC7984NotePool(minNoteConfirmations_) {}

    /// @notice Sets the pool's asset, owner, confirmation count and trusted forwarder, and draws the pool's OPRF
    ///         key. The three-argument {ERC7984NotePool-initialize} also works and leaves the forwarder unset.
    /// @param forwarder_ An {ERC7984Forwarder} bound to this proxy, or zero for none.
    function initialize(IERC7984 asset_, address owner_, uint32 noteConfirmations_, address forwarder_)
        external
        initializer
    {
        __ERC7984NotePool_init(asset_, owner_, noteConfirmations_);
        if (forwarder_ != address(0)) _setTrustedForwarder(forwarder_);
    }

    /// @notice Sets the trusted forwarder: an {ERC7984Forwarder} bound to this pool, or zero to turn gasless calls
    ///         off.
    function setTrustedForwarder(address forwarder) external onlyOwner {
        _setTrustedForwarder(forwarder);
    }
}
