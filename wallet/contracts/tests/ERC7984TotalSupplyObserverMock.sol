// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984} from "../token/ERC7984/ERC7984.sol";
import {ERC7984Mock} from "./ERC7984Mock.sol";
import {ERC7984TotalSupplyObserver} from "../token/ERC7984/extensions/ERC7984TotalSupplyObserver.sol";

/// @notice Test-only {ERC7984Mock} with {ERC7984TotalSupplyObserver}. Anyone can set the observer.
contract ERC7984TotalSupplyObserverMock is ERC7984Mock, ERC7984TotalSupplyObserver {
    constructor(string memory name_, string memory symbol_, string memory contractURI_)
        ERC7984Mock(name_, symbol_, contractURI_)
    {}

    function setTotalSupplyObserver(address newObserver) external {
        _setTotalSupplyObserver(newObserver);
    }

    function _update(address from, address to, gtUint256 amount, bool bypassRestrictions)
        internal
        override(ERC7984, ERC7984TotalSupplyObserver)
        returns (gtUint256)
    {
        return super._update(from, to, amount, bypassRestrictions);
    }
}
