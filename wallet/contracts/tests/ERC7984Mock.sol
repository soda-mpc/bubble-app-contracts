// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984} from "../token/ERC7984/ERC7984.sol";

/// @notice Test-only ERC-7984 token: anyone can mint or burn clear amounts. Deployed without a proxy.
contract ERC7984Mock is ERC7984 {
    constructor(string memory name_, string memory symbol_, string memory contractURI_) initializer {
        __ERC7984_init(name_, symbol_, contractURI_);
    }

    function mint(address to, uint256 amount) external returns (bytes32) {
        return _toBytes32(_mint(to, MpcCore.setPublic256(amount)));
    }

    function burn(address from, uint256 amount) external returns (bytes32) {
        return _toBytes32(_burn(from, MpcCore.setPublic256(amount)));
    }

    /// @notice Lets the caller decrypt the current total supply.
    function revealTotalSupply() external {
        MpcCore.permit(_totalSupply(), msg.sender);
    }

    function setContractURI(string calldata contractURI_) external {
        _setContractURI(contractURI_);
    }
}
