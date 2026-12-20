// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IStakingRebate {
    function addRebate(uint256 amount) external;
}

/// @title FeeRouter (O "Fee routing"): net fees split 80 / 10 / 5 / 5:
///        80% operations and the insurance reserve, 10% treasury, 5% staker rebates,
///        5% buyback-and-burn. Non-upgradeable; recipients fixed at deployment.
contract FeeRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant OPERATIONS_AND_INSURANCE_BPS = 8_000;
    uint256 public constant TREASURY_BPS = 1_000;
    uint256 public constant STAKER_REBATES_BPS = 500;
    uint256 public constant BUYBACK_AND_BURN_BPS = 500;

    IERC20 public immutable usdc;
    address public immutable operationsAndInsurance;
    address public immutable treasury;
    IStakingRebate public immutable staking;
    address public immutable buybackAndBurn;

    event Distributed(uint256 total, uint256 operations, uint256 treasury, uint256 rebates, uint256 buyback);

    constructor(address _usdc, address _ops, address _treasury, address _staking, address _buyback) {
        require(_usdc != address(0) && _ops != address(0) && _treasury != address(0) && _staking != address(0) && _buyback != address(0), "zero");
        usdc = IERC20(_usdc);
        operationsAndInsurance = _ops;
        treasury = _treasury;
        staking = IStakingRebate(_staking);
        buybackAndBurn = _buyback;
    }

    /// @notice Splits the USDC held. Callable by anyone.
    function distribute() external nonReentrant returns (uint256 total) {
        total = usdc.balanceOf(address(this));
        // slither-disable-next-line incorrect-equality -- intended zero check, reviewed (SECURITY.md, Slither triage)
        if (total == 0) return 0;
        uint256 t = total * TREASURY_BPS / BPS;
        uint256 r = total * STAKER_REBATES_BPS / BPS;
        uint256 b = total * BUYBACK_AND_BURN_BPS / BPS;
        uint256 o = total - t - r - b; // 80%, takes the rounding dust
        usdc.safeTransfer(operationsAndInsurance, o);
        usdc.safeTransfer(treasury, t);
        usdc.safeTransfer(buybackAndBurn, b);
        usdc.forceApprove(address(staking), r);
        staking.addRebate(r);
        emit Distributed(total, o, t, r, b);
    }
}
