// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {DeployTier2} from "../script/DeployTier2.s.sol";
import {DeployToken} from "../script/DeployToken.s.sol";
import {DeployLaunch} from "../script/DeployLaunch.s.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Base} from "./Base.t.sol";
import {Vm} from "forge-std/Vm.sol";

/// @dev The deploy scripts read process-wide environment variables, and forge runs test functions in
///      parallel. Every env-dependent check therefore runs in this one test, in order (N-098: the
///      former split made test_mainnet_guards fail now and then when another test set USDC_ADDRESS).
contract DeployScriptsTest is Base {
    address constant ZERO = address(0);

    function test_deploy_scripts_in_order() public {
        vm.setEnv("ORACLE_SIGNER_A", vm.toString(makeAddr("a")));
        vm.setEnv("ORACLE_SIGNER_B", vm.toString(makeAddr("b")));
        vm.setEnv("TIMELOCK_PROPOSER", vm.toString(makeAddr("multisig")));
        vm.setEnv("FEE_RECIPIENT", vm.toString(makeAddr("fees")));
        vm.setEnv("WINDOW_KEEPER", vm.toString(makeAddr("keeper")));
        vm.setEnv("USDC_ADDRESS", vm.toString(ZERO));
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "0");
        vm.setEnv("CONFIRM_MAINNET", "0");
        vm.setEnv("ORACLE_MIN_POST_INTERVAL_SECONDS", "");
        vm.setEnv("ORACLE_MIN_UNLOCKED_GAP_SECONDS", "");

        _refusesOtherChains();
        _mainnetGuards();
        _testChainsDeploy();
        _tokenSuiteDeploys();
        _launchInOneRun();
    }

    function _refusesOtherChains() internal {
        vm.chainId(1);
        DeployTier2 s = new DeployTier2();
        vm.expectRevert(bytes("chains 99801/99901/46630 only"));
        s.run();
    }

    function _mainnetGuards() internal {
        vm.chainId(99901);
        DeployTier2 s = new DeployTier2();
        vm.setEnv("CONFIRM_MAINNET", "0");
        vm.expectRevert(bytes("set CONFIRM_MAINNET=99901"));
        s.run();
        vm.setEnv("CONFIRM_MAINNET", "99901");
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "172800");
        vm.expectRevert(bytes("USDC_ADDRESS required on mainnet"));
        s.run();
        // the timelock (N-085): mainnet is exactly 48 hours, and any other setting is refused
        assertEq(s.timelockDelay(), 48 hours);
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "0");
        vm.expectRevert(bytes("mainnet timelock must be 48 hours"));
        s.timelockDelay();
        vm.expectRevert(bytes("mainnet timelock must be 48 hours"));
        s.run();
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "172801");
        vm.expectRevert(bytes("mainnet timelock must be 48 hours"));
        s.timelockDelay();
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "0");
        vm.setEnv("CONFIRM_MAINNET", "0");
        // the post interval (N-105): mainnet is exactly 10 minutes, any other setting is refused
        vm.setEnv("ORACLE_MIN_POST_INTERVAL_SECONDS", "600");
        assertEq(s.postInterval(), 600);
        vm.setEnv("ORACLE_MIN_POST_INTERVAL_SECONDS", "30");
        vm.expectRevert(bytes("mainnet post interval must be 10 minutes"));
        s.postInterval();
        vm.setEnv("ORACLE_MIN_POST_INTERVAL_SECONDS", "601");
        vm.expectRevert(bytes("mainnet post interval must be 10 minutes"));
        s.postInterval();
        vm.setEnv("ORACLE_MIN_POST_INTERVAL_SECONDS", "");
        // the lock gap (N-109): mainnet is exactly 1 hour, any other setting is refused
        assertEq(s.unlockedGap(), 3600);
        vm.setEnv("ORACLE_MIN_UNLOCKED_GAP_SECONDS", "3600");
        assertEq(s.unlockedGap(), 3600);
        vm.setEnv("ORACLE_MIN_UNLOCKED_GAP_SECONDS", "60");
        vm.expectRevert(bytes("mainnet lock gap must be 1 hour"));
        s.unlockedGap();
        vm.setEnv("CONFIRM_MAINNET", "99901");
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "172800");
        vm.expectRevert(bytes("mainnet lock gap must be 1 hour"));
        s.run();
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "0");
        vm.setEnv("CONFIRM_MAINNET", "0");
        vm.setEnv("ORACLE_MIN_UNLOCKED_GAP_SECONDS", "3601");
        vm.expectRevert(bytes("mainnet lock gap must be 1 hour"));
        s.unlockedGap();
        vm.setEnv("ORACLE_MIN_UNLOCKED_GAP_SECONDS", "");
        // no test market on mainnet
        assertFalse(s.listsTestMarket());
        // test chains: the test-only setting, 0 seconds
        vm.chainId(99801);
        assertEq(s.timelockDelay(), 0);
        vm.chainId(46630);
        assertEq(s.timelockDelay(), 0);
        // test chains: the post interval defaults to 30 seconds
        assertEq(s.postInterval(), 30);
        vm.chainId(99801);
        assertEq(s.postInterval(), 30);
        // test chains: the lock gap defaults to 60 seconds
        assertEq(s.unlockedGap(), 60);
        vm.chainId(46630);
        assertEq(s.unlockedGap(), 60);
    }

    function _testChainsDeploy() internal {
        vm.chainId(99801);
        new DeployTier2().run();
        // test-only Orbit testnet (docs/TESTNET.md): the stand-in USDC and the e2e test market
        vm.chainId(46630);
        DeployTier2 s = new DeployTier2();
        assertTrue(s.listsTestMarket());
        s.run();
        assertEq(oracle.MIN_POST_INTERVAL(), 600); // the Base fixture: the mainnet value
    }

    function _tokenSuiteDeploys() internal {
        vm.chainId(99801);
        vm.setEnv("USDC_ADDRESS", vm.toString(address(usdc)));
        vm.setEnv("ELYSIUM_ENGINE", vm.toString(address(engine)));
        vm.setEnv("CLBR_TREASURY", vm.toString(makeAddr("treasury")));
        vm.setEnv("CLBR_SUPPLY", "1000000000000000000000000000");
        vm.setEnv("OPS_INSURANCE", vm.toString(makeAddr("ops")));
        vm.setEnv("SWAP_ROUTER", vm.toString(makeAddr("router")));
        vm.setEnv("BUYBACK_KEEPER", vm.toString(makeAddr("bk")));
        vm.setEnv("STAKING_TIER_MIN", "1000000000000000000000,10000000000000000000000");
        vm.setEnv("STAKING_TIER_DISCOUNT_BPS", "1000,2500");
        vm.recordLogs();
        new DeployToken().run();
        _ownedByTimelock();
        vm.chainId(46630); // test-only Orbit testnet
        new DeployToken().run();
        DeployToken other = new DeployToken();
        vm.chainId(1);
        vm.expectRevert(bytes("chains 99801/99901/46630 only"));
        other.run();
    }

    /// @dev N-111 (audit L-12): CLBRStaking and PromotionVotes are owned by the engine's timelock
    function _ownedByTimelock() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 transferred = keccak256("OwnershipTransferred(address,address)");
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length == 3 && logs[i].topics[0] == transferred && logs[i].emitter != address(engine)) {
                assertEq(address(uint160(uint256(logs[i].topics[2]))), address(timelock));
                ++n;
            }
        }
        assertEq(n, 2); // CLBRStaking and PromotionVotes
    }

    /// @dev N-130: mainnet is one run from the deployer (all wiring, signers, keepers, markets) and the
    ///      48-hour timelock receives ownership at the end: nothing waits on launch day, and every
    ///      change after launch waits 48 hours.
    function _launchInOneRun() internal {
        vm.chainId(99901);
        // the step-by-step scripts refuse mainnet
        vm.setEnv("CONFIRM_MAINNET", "99901");
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "172800");
        DeployTier2 t2 = new DeployTier2();
        vm.expectRevert(bytes("mainnet: use DeployLaunch (N-130)"));
        t2.run();
        DeployToken tok = new DeployToken();
        vm.expectRevert(bytes("mainnet: use DeployLaunch (N-130)"));
        tok.run();

        DeployLaunch s = new DeployLaunch();
        vm.setEnv("CLBR_COMMUNITY", vm.toString(makeAddr("community")));
        vm.setEnv("CLBR_TEAM", vm.toString(makeAddr("team")));
        vm.setEnv("CLBR_DISTRIBUTION", vm.toString(makeAddr("distribution")));
        vm.setEnv("CLBR_LIQUIDITY", vm.toString(makeAddr("liquidity")));
        address router = makeAddr("universalRouter");
        vm.setEnv("SWAP_ROUTER", vm.toString(router));
        vm.expectRevert(bytes("SWAP_ROUTER has no code"));
        s.launch();
        vm.etch(router, hex"00");
        vm.setEnv("PERMIT2", vm.toString(makeAddr("permit2")));
        vm.expectRevert(bytes("PERMIT2 has no code"));
        s.launch();
        vm.setEnv("CONFIRM_MAINNET", "0");
        vm.expectRevert(bytes("set CONFIRM_MAINNET=99901"));
        s.launch();
        vm.setEnv("CONFIRM_MAINNET", "99901");
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "3600");
        vm.expectRevert(bytes("mainnet timelock must be 48 hours"));
        s.launch();
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "172800");
        // the full run here is on 99801 with the same 48 hours and no Uniswap (no pool, the liquidity
        // bucket goes to its wallet); the mainnet run with the real Uniswap is the fork rehearsal
        // (scripts/rehearse-mainnet.ts)
        vm.chainId(99801);
        vm.setEnv("SWAP_ROUTER", "");
        vm.setEnv("PERMIT2", "");

        uint256 t0 = block.timestamp;
        DeployLaunch.Out memory o = s.launch();
        assertEq(block.timestamp, t0); // no time passes: launch day has no wait
        assertEq(o.timelock.getMinDelay(), 48 hours);
        assertEq(o.engine.owner(), address(o.timelock));
        assertEq(o.staking.owner(), address(o.timelock));
        assertEq(o.votes.owner(), address(o.timelock));
        assertEq(o.engine.feeRecipient(), address(o.feeRouter));
        assertEq(address(o.engine.staking()), address(o.staking));
        assertEq(address(o.engine.pool()), address(o.pool));
        assertEq(address(o.leagues.staking()), address(o.staking));
        // the $CLBR buckets (N-131): vesting with no admin, the reserve with the timelock, nothing left with the deployer
        assertEq(o.clbr.totalSupply(), 1_000_000_000e18);
        assertEq(o.clbr.balanceOf(address(o.communityVesting)), 350_000_000e18);
        assertEq(o.clbr.balanceOf(address(o.teamVesting)), 150_000_000e18);
        assertEq(o.clbr.balanceOf(address(o.timelock)), 100_000_000e18);
        assertEq(o.clbr.balanceOf(makeAddr("treasury")), 200_000_000e18);
        assertEq(o.clbr.balanceOf(makeAddr("distribution")), 100_000_000e18);
        assertEq(o.clbr.balanceOf(makeAddr("liquidity")), 100_000_000e18);
        assertEq(o.teamVesting.start(), t0 + 12 * s.MONTH());
        assertEq(o.teamVesting.duration(), 36 * s.MONTH());
        assertEq(o.communityVesting.duration(), 36 * s.MONTH());
        vm.warp(t0 + 12 * s.MONTH() - 1);
        assertEq(o.teamVesting.releasable(address(o.clbr)), 0); // the cliff
        vm.warp(t0 + 30 * s.MONTH());
        assertEq(o.teamVesting.releasable(address(o.clbr)), 75_000_000e18); // half of 36 months after the cliff
        assertEq(o.communityVesting.releasable(address(o.clbr)), 291_666_666666666666666666666);
        vm.warp(t0);
        assertEq(o.marketsListed, vm.parseJsonBytes32Array(vm.readFile(string.concat(vm.projectRoot(), "/script/markets.json")), ".ids").length + s.TEST_MARKETS());

        // after launch: a change is scheduled by the proposer and waits the full 48 hours
        address multisig = makeAddr("multisig");
        bytes memory call = abi.encodeCall(PerpEngine.setParams, (address(o.oracle), makeAddr("elsewhere"), 1_000, 1e15));
        vm.prank(multisig);
        o.timelock.schedule(address(o.engine), 0, call, bytes32(0), bytes32(0), 48 hours);
        vm.prank(multisig);
        vm.expectRevert();
        o.timelock.execute(address(o.engine), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 48 hours - 1);
        vm.prank(multisig);
        vm.expectRevert();
        o.timelock.execute(address(o.engine), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 1);
        vm.prank(multisig);
        o.timelock.execute(address(o.engine), 0, call, bytes32(0), bytes32(0));
        assertEq(o.engine.feeRecipient(), makeAddr("elsewhere"));
        // and the deployer cannot change anything directly
        vm.expectRevert();
        o.engine.setStaking(address(0));
        vm.setEnv("CONFIRM_MAINNET", "0");
        vm.setEnv("TIMELOCK_DELAY_SECONDS", "0");
    }
}
