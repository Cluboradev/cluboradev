// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev Interfaces as written in Clubora_Backend.md §7, plus the owner-approved match lock (SPEC_NOTES N-091):
///      ClubOracle.locked and the engine's queued closes.

interface IClubOracle {
    function post(bytes32 clubId, uint256 formPrice1e8, uint64 resultId, bytes calldata sigA, bytes calldata sigB) external; // 2 signer keys, monotonic resultId
    function priceOf(bytes32 clubId) external view returns (uint256 px, uint64 updatedAt, bool held);
    function locked(bytes32 clubId) external view returns (bool); // from scheduled kickoff until the result is applied and the price converged (N-091)
}

interface IPerpEngine {
    function open(bytes32 clubId, bool long, uint256 collateral, uint256 leverage1e2) external returns (uint256 posId); // ≤2x
    function close(uint256 posId) external; // queued while the club is locked, settled after (N-091)
    function settle(uint256 posId) external; // anyone: completes a queued close once the lock is over
    function liquidate(uint256 posId) external; // keeper, bounty 1% of remaining margin
    function fundingIndex(bytes32 clubId) external view returns (int256);
}

interface ILiquidityPool {
    // the counterparty to all Tier-2 positions
    function deposit(uint256 usdc) external returns (uint256 shares); // refused while a result is public but not yet priced (N-133)
    function requestWithdraw(uint256 shares) external; // processed immediately, except inside a live-result window or a match lock with pool exposure (queued until neither holds, checked at payment; N-113, N-135, N-136)
    function nav() external view returns (uint256);
}
