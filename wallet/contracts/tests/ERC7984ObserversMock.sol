// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC7984Mock} from "./ERC7984Mock.sol";
import {ERC7984Observers} from "../token/ERC7984/extensions/ERC7984Observers.sol";

/// @notice Test-only {ERC7984Mock} with {ERC7984Observers}. Anyone can add or remove observers.
contract ERC7984ObserversMock is ERC7984Mock, ERC7984Observers {
    constructor(string memory name_, string memory symbol_, string memory contractURI_)
        ERC7984Mock(name_, symbol_, contractURI_)
    {}

    function addObserver(address observer) external {
        _addObserver(observer);
    }

    function removeObserver(address observer) external {
        _removeObserver(observer);
    }

    /// @dev `block.number` as contracts see it (the L1 block on Arbitrum), which GCACL's one-change-per-block rule
    ///      uses. Lets the tests wait for it to advance.
    function blockNumber() external view returns (uint256) {
        return block.number;
    }
}
