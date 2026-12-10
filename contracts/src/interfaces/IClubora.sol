// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @dev Interfaces exactly as written in Clubora_Backend.md §7.

interface IClubOracle {
    function post(bytes32 clubId, uint256 formPrice1e8, uint64 resultId, bytes calldata sigA, bytes calldata sigB) external; // 2 signer keys, monotonic resultId
    function priceOf(bytes32 clubId) external view returns (uint256 px, uint64 updatedAt, bool held);
}

interface IPerpEngine {
    function open(bytes32 clubId, bool long, uint256 collateral, uint256 leverage1e2) external returns (uint256 posId); // ≤2x
    function close(uint256 posId) external;
    function liquidate(uint256 posId) external; // keeper, bounty 1% of remaining margin
    function fundingIndex(bytes32 clubId) external view returns (int256);
}

interface ILiquidityPool {
    // the counterparty to all Tier-2 positions
    function deposit(uint256 usdc) external returns (uint256 shares);
    function requestWithdraw(uint256 shares) external; // processed immediately, except inside a live-result window with pool exposure (≤15 min)
    function nav() external view returns (uint256);
}
