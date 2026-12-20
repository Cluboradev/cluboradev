// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {CLBRToken} from "../src/CLBRToken.sol";
import {CLBRStaking} from "../src/CLBRStaking.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {BuybackBurn} from "../src/BuybackBurn.sol";
import {PromotionVotes} from "../src/PromotionVotes.sol";
import {FanLeagues} from "../src/FanLeagues.sol";
import {PerpEngine} from "../src/PerpEngine.sol";

/// @notice M6: $CLBR, CLBRStaking, BuybackBurn, FeeRouter, PromotionVotes, FanLeagues on Elysium.
///         Test chains only, onto an engine already owned by its timelock: the script prints the two
///         wiring calls for the timelock. Mainnet uses DeployLaunch, which wires everything before the
///         handover (N-130).
contract DeployToken is Script {
    struct Cfg {
        address usdc;
        address engine;
        address treasury;
        uint256 supply;
        address ops;
        address admin; // the engine's owner: the TimelockController (N-111)
        address swapRouter;
        address buybackKeeper;
    }

    function _cfg() internal view returns (Cfg memory c) {
        c.usdc = vm.envAddress("USDC_ADDRESS");
        c.engine = vm.envAddress("ELYSIUM_ENGINE");
        c.treasury = vm.envAddress("CLBR_TREASURY");
        c.supply = vm.envUint("CLBR_SUPPLY");
        c.ops = vm.envAddress("OPS_INSURANCE");
        // CLBRStaking (setTiers) and PromotionVotes (open) are owned by the engine's timelock, like the
        // engine: no key outside the timelock can change the fee cuts (audit 2026-12-11 L-12, N-111)
        c.admin = PerpEngine(c.engine).owner();
        require(c.admin.code.length > 0, "engine owner must be the timelock");
        c.swapRouter = vm.envAddress("SWAP_ROUTER");
        c.buybackKeeper = vm.envAddress("BUYBACK_KEEPER");
    }

    function _tiers() internal view returns (CLBRStaking.Tier[] memory tiers) {
        uint256[] memory minStakes = vm.envUint("STAKING_TIER_MIN", ",");
        uint256[] memory discounts = vm.envUint("STAKING_TIER_DISCOUNT_BPS", ",");
        require(minStakes.length == discounts.length, "tiers");
        tiers = new CLBRStaking.Tier[](minStakes.length);
        for (uint256 i; i < tiers.length; ++i) tiers[i] = CLBRStaking.Tier(minStakes[i], uint16(discounts[i]));
    }

    function run() external {
        // Elysium testnet / mainnet, plus the test-only Orbit testnet 46630 (docs/TESTNET.md, N-084)
        require(block.chainid == 99801 || block.chainid == 99901 || block.chainid == 46630, "chains 99801/99901/46630 only");
        // mainnet: DeployLaunch deploys this suite and wires the engine in the same run (N-130)
        require(block.chainid != 99901, "mainnet: use DeployLaunch (N-130)");
        Cfg memory c = _cfg();
        CLBRStaking.Tier[] memory tiers = _tiers();

        vm.startBroadcast();
        CLBRToken clbr = new CLBRToken(c.treasury, c.supply);
        CLBRStaking staking = new CLBRStaking(address(clbr), c.usdc, c.admin, tiers);
        // test chains have no Uniswap: router and Permit2 are SWAP_ROUTER (any non-zero address; the
        // buyback is a mainnet feature, N-131)
        BuybackBurn bb = new BuybackBurn(c.usdc, address(clbr), c.swapRouter, c.swapRouter, c.buybackKeeper, 10_000, 200);
        FeeRouter router = new FeeRouter(c.usdc, c.ops, c.treasury, address(staking), address(bb));
        PromotionVotes votes = new PromotionVotes(address(staking), c.admin);
        FanLeagues leagues = new FanLeagues(address(staking));
        vm.stopBroadcast();

        console.log("CLBRToken", address(clbr));
        console.log("CLBRStaking", address(staking));
        console.log("CLBRStaking and PromotionVotes owner (timelock)", c.admin);
        console.log("BuybackBurn", address(bb));
        console.log("FeeRouter", address(router));
        console.log("PromotionVotes", address(votes));
        console.log("FanLeagues", address(leagues));
        _printTimelockCalls(PerpEngine(c.engine), address(staking), address(router));
    }

    function _printTimelockCalls(PerpEngine e, address staking, address router) internal view {
        console.log("timelock call 1 (target = engine): setStaking");
        console.logBytes(abi.encodeCall(PerpEngine.setStaking, (staking)));
        console.log("timelock call 2 (target = engine): setParams with feeRecipient = FeeRouter");
        console.logBytes(abi.encodeCall(PerpEngine.setParams, (address(e.oracle()), router, e.maintenanceBps(), e.maxFundingPerDay1e18())));
    }
}
