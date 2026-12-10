// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title $CLBR (O "Token: $CLBR (access, not a revenue claim)"). Non-upgradeable, fixed supply
///        minted once to the treasury; burnable (buyback-and-burn). Supply is a deploy parameter
///        (SPEC_NOTES N-072).
contract CLBRToken is ERC20, ERC20Burnable {
    constructor(address treasury, uint256 supply) ERC20("Clubora", "CLBR") {
        require(treasury != address(0) && supply > 0, "init");
        _mint(treasury, supply);
    }
}
