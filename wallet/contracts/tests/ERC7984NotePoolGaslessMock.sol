// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC7984NotePool} from "../notes/ERC7984NotePool.sol";
import {ERC7984NotePoolGasless} from "../notes/extensions/ERC7984NotePoolGasless.sol";

/// @notice Test-only gasless note pool: the owner sets the trusted forwarder. Deployed behind an ERC-1967 proxy.
contract ERC7984NotePoolGaslessMock is ERC7984NotePoolGasless {
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(uint32 minNoteConfirmations_) ERC7984NotePool(minNoteConfirmations_) {}

    function setTrustedForwarder(address forwarder) external onlyOwner {
        _setTrustedForwarder(forwarder);
    }
}
