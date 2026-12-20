// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

/// @title CLBRStaking (O "Token"): staking cuts trading fees (fee tiers), stake weighs promotion
///        votes, stakers create fan leagues, and staker rebates (5% of net fees, via FeeRouter)
///        are shared pro rata by stake. Non-upgradeable.
/// @dev   Stake lock (SPEC_NOTES N-095): stake can be withdrawn 7 days after the account last
///        staked. Staking just before a fee distribution (or around one trade, for the fee tier)
///        and leaving straight after is therefore not possible; whoever shares a rebate or a fee cut
///        has kept their stake for at least a week.
contract CLBRStaking is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant BPS = 10_000;
    uint256 public constant STAKE_LOCK = 7 days;
    uint256 public constant MAX_TIERS = 8;

    IERC20 public immutable clbr;
    IERC20 public immutable usdc;

    struct Tier {
        uint256 minStake;
        uint16 discountBps; // fee cut
    }
    Tier[] public tiers; // ascending minStake (N-073)

    mapping(address => uint256) public staked;
    mapping(address => uint256) public lastStakeAt;
    uint256 public totalStaked;
    mapping(address => Checkpoints.Trace208) internal history;

    // staker rebates: USDC per staked token, accumulated (1e18 precision)
    uint256 public rebatePerToken;
    mapping(address => uint256) internal paidPerToken;
    mapping(address => uint256) public rebateOwed;
    uint256 public unallocated; // rebates that arrived while nothing was staked

    event Staked(address indexed user, uint256 amount);
    event Unstaked(address indexed user, uint256 amount);
    event RebateAdded(uint256 amount);
    event RebateClaimed(address indexed user, uint256 amount);
    event TiersSet(uint256 count);

    constructor(address _clbr, address _usdc, address owner_, Tier[] memory _tiers) Ownable(owner_) {
        clbr = IERC20(_clbr);
        usdc = IERC20(_usdc);
        _setTiers(_tiers);
    }

    function setTiers(Tier[] calldata _tiers) external onlyOwner {
        _setTiers(_tiers);
    }

    function _setTiers(Tier[] memory t) internal {
        require(t.length <= MAX_TIERS, "tiers"); // feeDiscountBps loops over them in every open (N-111)
        delete tiers;
        for (uint256 i; i < t.length; ++i) {
            require(t[i].discountBps <= BPS, "discount");
            if (i > 0) require(t[i].minStake > t[i - 1].minStake, "order");
            tiers.push(t[i]);
        }
        emit TiersSet(t.length);
    }

    /// @notice fee cut for a trader, from the highest tier reached by current stake
    function feeDiscountBps(address user) external view returns (uint256 d) {
        uint256 s = staked[user];
        for (uint256 i; i < tiers.length; ++i) if (s >= tiers[i].minStake) d = tiers[i].discountBps;
    }

    function tierCount() external view returns (uint256) {
        return tiers.length;
    }

    function stake(uint256 amount) external nonReentrant {
        require(amount > 0, "zero");
        _settle(msg.sender);
        clbr.safeTransferFrom(msg.sender, address(this), amount);
        staked[msg.sender] += amount;
        totalStaked += amount;
        lastStakeAt[msg.sender] = block.timestamp;
        _checkpoint(msg.sender);
        emit Staked(msg.sender, amount);
    }

    function unstake(uint256 amount) external nonReentrant {
        require(amount > 0 && staked[msg.sender] >= amount, "amount");
        require(block.timestamp >= lastStakeAt[msg.sender] + STAKE_LOCK, "locked");
        _settle(msg.sender);
        staked[msg.sender] -= amount;
        totalStaked -= amount;
        _checkpoint(msg.sender);
        clbr.safeTransfer(msg.sender, amount);
        emit Unstaked(msg.sender, amount);
    }

    /// @notice stake at a past timestamp (promotion vote weight)
    function stakeAt(address user, uint256 timestamp) external view returns (uint256) {
        return history[user].upperLookupRecent(uint48(timestamp));
    }

    /// @notice FeeRouter adds the staker-rebate share (USDC already transferred here)
    function addRebate(uint256 amount) external {
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        uint256 total = amount + unallocated;
        if (totalStaked == 0) {
            unallocated = total;
        } else {
            unallocated = 0;
            rebatePerToken += total * 1e18 / totalStaked;
        }
        emit RebateAdded(amount);
    }

    function pendingRebate(address user) public view returns (uint256) {
        return rebateOwed[user] + staked[user] * (rebatePerToken - paidPerToken[user]) / 1e18;
    }

    function claimRebate() external nonReentrant returns (uint256 amount) {
        _settle(msg.sender);
        amount = rebateOwed[msg.sender];
        rebateOwed[msg.sender] = 0;
        if (amount > 0) usdc.safeTransfer(msg.sender, amount);
        emit RebateClaimed(msg.sender, amount);
    }

    function _settle(address user) internal {
        rebateOwed[user] = pendingRebate(user);
        paidPerToken[user] = rebatePerToken;
    }

    function _checkpoint(address user) internal {
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        history[user].push(uint48(block.timestamp), uint208(staked[user]));
    }
}
