// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC7984} from "../token/ERC7984/ERC7984.sol";
import {ERC7984Mock} from "./ERC7984Mock.sol";
import {ERC7984TxOriginInputs} from "../token/ERC7984/extensions/ERC7984TxOriginInputs.sol";

/// @notice Test-only {ERC7984Mock} with {ERC7984TxOriginInputs}.
contract ERC7984TxOriginInputsMock is ERC7984Mock, ERC7984TxOriginInputs {
    constructor(string memory name_, string memory symbol_, string memory contractURI_)
        ERC7984Mock(name_, symbol_, contractURI_)
    {}

    function _isAuthorizedInputOwner(address owner)
        internal
        view
        override(ERC7984, ERC7984TxOriginInputs)
        returns (bool)
    {
        return super._isAuthorizedInputOwner(owner);
    }
}
