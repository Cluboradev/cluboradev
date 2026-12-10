// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IStakeAt {
    function stakeAt(address user, uint256 timestamp) external view returns (uint256);
}

/// @title PromotionVotes (B§2 "Monthly promotion", O "Promotion votes"). Non-upgradeable.
/// @notice Each month the top Tier-2 market by 30-day volume is put to a stake vote; the vote
///         gates its purchase into the next HIP-3 slot. Weight = stake at the round's opening
///         time (no double counting by moving stake). Passes on more stake for than against
///         (N-075).
contract PromotionVotes is Ownable {
    IStakeAt public immutable staking;

    struct Round {
        bytes32 month; // e.g. "2027-03"
        bytes32 clubId; // on-chain club id of the volume-rule candidate
        uint256 volume30d; // USDC 1e6, from the indexer (informational, logged on chain)
        uint64 snapshot;
        uint64 endsAt;
        uint256 forStake;
        uint256 againstStake;
        bool finalized;
        bool passed;
    }
    Round[] public rounds;
    mapping(uint256 => mapping(address => bool)) public voted;

    event RoundOpened(uint256 indexed id, bytes32 month, bytes32 clubId, uint256 volume30d, uint64 endsAt);
    event Voted(uint256 indexed id, address indexed voter, bool support, uint256 weight);
    event Finalized(uint256 indexed id, bool passed, uint256 forStake, uint256 againstStake);

    constructor(address _staking, address owner_) Ownable(owner_) {
        staking = IStakeAt(_staking);
    }

    function open(bytes32 month, bytes32 clubId, uint256 volume30d, uint64 endsAt) external onlyOwner returns (uint256 id) {
        require(endsAt > block.timestamp, "end");
        // snapshot one second before opening, so stake added in the opening block does not count
        rounds.push(Round(month, clubId, volume30d, uint64(block.timestamp - 1), endsAt, 0, 0, false, false));
        id = rounds.length - 1;
        emit RoundOpened(id, month, clubId, volume30d, endsAt);
    }

    function vote(uint256 id, bool support) external {
        Round storage r = rounds[id];
        require(block.timestamp < r.endsAt, "closed");
        require(!voted[id][msg.sender], "voted");
        uint256 w = staking.stakeAt(msg.sender, r.snapshot);
        require(w > 0, "no stake");
        voted[id][msg.sender] = true;
        if (support) r.forStake += w;
        else r.againstStake += w;
        emit Voted(id, msg.sender, support, w);
    }

    /// @notice anyone may finalize after the end
    function finalize(uint256 id) external returns (bool passed) {
        Round storage r = rounds[id];
        require(block.timestamp >= r.endsAt && !r.finalized, "not yet");
        r.finalized = true;
        r.passed = passed = r.forStake > r.againstStake;
        emit Finalized(id, passed, r.forStake, r.againstStake);
    }

    /// @notice share of stake voting for, in basis points (promotions.vote_pct)
    function votePctBps(uint256 id) external view returns (uint256) {
        Round storage r = rounds[id];
        uint256 t = r.forStake + r.againstStake;
        return t == 0 ? 0 : r.forStake * 10_000 / t;
    }

    function roundCount() external view returns (uint256) {
        return rounds.length;
    }
}
