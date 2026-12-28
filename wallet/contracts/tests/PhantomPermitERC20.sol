// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test-only ERC-20 with no `permit` whose fallback accepts any call, like WETH9 on Ethereum: a `permit`
///         call succeeds and sets nothing (a "phantom permit"). Anyone can mint.
contract PhantomPermitERC20 is ERC20 {
    constructor() ERC20("Phantom Permit", "PHP") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    fallback() external payable {}

    receive() external payable {}
}
