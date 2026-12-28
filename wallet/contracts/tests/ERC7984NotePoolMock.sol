// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC7984} from "../interfaces/IERC7984.sol";
import {ERC7984NotePool} from "../notes/ERC7984NotePool.sol";

/// @notice Test-only note pool: lets anyone decrypt the outstanding total and the pool's balance in its asset, so a
///         test can check the backing. Deployed behind an ERC-1967 proxy like the pool.
contract ERC7984NotePoolMock is ERC7984NotePool {
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(uint32 minNoteConfirmations_) ERC7984NotePool(minNoteConfirmations_) {}

    function revealOutstanding() external {
        MpcCore.permit(_outstanding(), msg.sender);
    }

    function revealBacking() external {
        MpcCore.permit(_toGtUint256(IERC7984(asset()).confidentialBalanceOf(address(this))), msg.sender);
    }
}
