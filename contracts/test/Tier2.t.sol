// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

contract OracleTest is Base {
    function test_post_requires_both_signers() public {
        vm.warp(block.timestamp + 10 minutes); // the 10-minute post interval (N-092)
        bytes32 d = oracle.postDigest(ARS, 115e8, 2);
        (bytes memory a,) = sigs(d);
        vm.expectRevert(ClubOracle.BadSignature.selector);
        oracle.post(ARS, 115e8, 2, a, a);
        (bytes memory a2, bytes memory b2) = sigs(d);
        oracle.post(ARS, 115e8, 2, a2, b2);
        (uint256 px, uint64 at, bool held) = oracle.priceOf(ARS);
        assertEq(px, 115e8);
        assertEq(at, block.timestamp);
        assertFalse(held);
    }

    function test_resultId_monotonic() public {
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, 90e8, 1));
        vm.expectRevert(ClubOracle.NotMonotonic.selector);
        oracle.post(ARS, 90e8, 1, a, b); // id 1 already used in setUp
    }

    function test_signature_bound_to_price_and_club() public {
        vm.warp(block.timestamp + 10 minutes);
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, 90e8, 5));
        vm.expectRevert(ClubOracle.BadSignature.selector);
        oracle.post(LIV, 90e8, 5, a, b);
        vm.expectRevert(ClubOracle.BadSignature.selector);
        oracle.post(ARS, 91e8, 5, a, b);
    }

    function test_hold() public {
        hold(ARS, true);
        (,, bool held) = oracle.priceOf(ARS);
        assertTrue(held);
        hold(ARS, false);
        (,, held) = oracle.priceOf(ARS);
        assertFalse(held);
    }
}

contract EngineTest is Base {
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address lp1 = makeAddr("lp1");
    address kpr = makeAddr("keeper");

    function setUp() public override {
        super.setUp();
        lp(lp1, 1_000_000e6);
    }

    function test_leverage_max_2x() public {
        fund(alice, 1_000e6);
        vm.prank(alice);
        vm.expectRevert(PerpEngine.Leverage.selector);
        engine.open(ARS, true, 1_000e6, 201);
        vm.prank(alice);
        engine.open(ARS, true, 1_000e6, 200);
    }

    function test_opening_fee_0_08_percent() public {
        uint256 id = openAs(alice, ARS, true, 10_000e6, 200);
        // fee = 10,000 · 2 · 0.0008 = 16 USDC
        assertEq(usdc.balanceOf(fees), 16e6);
        (,,, uint256 collateral,, uint256 notional,) = engine.positions(id);
        assertEq(collateral, 9_984e6);
        assertEq(notional, 19_968e6);
    }

    function test_club_exposure_cap_2_percent_of_nav() public {
        // NAV 1,000,000 → club cap 20,000 net notional
        openAs(alice, ARS, true, 10_000e6, 200); // ≈19,968
        fund(bob, 1_000e6);
        vm.prank(bob);
        vm.expectRevert(PerpEngine.ClubExposure.selector);
        engine.open(ARS, true, 1_000e6, 200);
        // an open that reduces net exposure is allowed
        openAs(bob, ARS, false, 1_000e6, 200);
    }

    function test_sport_exposure_cap_25_percent() public {
        // NAV 1,000,000: club cap 20,000, sport cap 250,000. List 13 football clubs; each long
        // ≈19,968 stays under its club cap; the 13th takes football past 25% and is refused.
        bytes32[] memory ids = new bytes32[](13);
        bytes32[] memory sp = new bytes32[](13);
        for (uint256 i; i < 13; ++i) {
            ids[i] = keccak256(abi.encode("fb:club", i));
            sp[i] = FB;
        }
        vm.prank(address(timelock));
        engine.listMarkets(ids, sp);
        for (uint256 i; i < 13; ++i) post(ids[i], 100e8);
        for (uint256 i; i < 12; ++i) openAs(makeAddr(string(abi.encode(i))), ids[i], true, 10_000e6, 200);
        assertApproxEqAbs(uint256(engine.sportExposure(FB)), 12 * 19_968e6, 12);
        fund(bob, 10_000e6);
        vm.prank(bob);
        vm.expectRevert(PerpEngine.SportExposure.selector);
        engine.open(ids[12], true, 10_000e6, 200);
        // another sport is unaffected
        openAs(bob, LAL, true, 5_000e6, 200);
    }

    function test_hold_pauses_opens_not_closes() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        hold(ARS, true);
        fund(bob, 1_000e6);
        vm.prank(bob);
        vm.expectRevert(PerpEngine.Held.selector);
        engine.open(ARS, true, 1_000e6, 200);
        vm.prank(alice);
        engine.close(id); // closes never paused
    }

    function test_close_profit_paid_by_pool() public {
        vm.warp(block.timestamp + 10 minutes); // so the post needs no wait (no funding accrues)
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        post(ARS, 110e8); // +10% → +10% of notional (1,996.8) = +199.68
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        engine.close(id);
        assertApproxEqAbs(usdc.balanceOf(alice) - before, 998.4e6 + 199.68e6, 2);
        assertEq(usdc.balanceOf(address(engine)), 0);
    }

    function test_liquidation_bounty_1_percent_of_remaining_margin() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200); // collateral 998.4, notional 1,996.8
        post(ARS, 55e8); // value 1,098.24 → equity 998.4 − 898.56 = 99.84 < 10% of 1,098.24
        assertTrue(engine.isLiquidatable(id));
        uint256 poolBefore = usdc.balanceOf(address(pool));
        vm.prank(kpr);
        engine.liquidate(id);
        // 100 → 55 takes four posts 10 minutes apart (N-092); longs pay ~0.03 USDC of funding meanwhile
        assertApproxEqAbs(usdc.balanceOf(kpr), 0.9984e6, 1e3);
        assertApproxEqAbs(usdc.balanceOf(alice), 99.84e6 - 0.9984e6, 0.05e6);
        assertApproxEqAbs(usdc.balanceOf(address(pool)) - poolBefore, 898.56e6, 0.05e6);
    }

    function test_liquidation_callable_during_hold_and_by_anyone() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        post(ARS, 50e8);
        hold(ARS, true);
        vm.prank(makeAddr("anyone"));
        engine.liquidate(id);
    }

    /// 2026-12-21 e2e on 46630 ("position 2 not liquidatable ... equity 0.00"): the rule itself holds, a position at
    /// or below zero equity is always liquidatable; the e2e had read a position the worker's keeper had already
    /// taken, which reads as gone (owner 0: not liquidatable, equity 0) and cannot be liquidated twice
    function test_zero_or_negative_equity_is_liquidatable_and_a_taken_position_reads_as_gone() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200); // collateral 998.4, notional 1,996.8: equity 0 near 50
        post(ARS, 50e8);
        assertLe(engine.equityOf(id), 1e6);
        assertTrue(engine.isLiquidatable(id));
        post(ARS, 40e8); // under water: equity < 0
        assertLt(engine.equityOf(id), 0);
        assertTrue(engine.isLiquidatable(id));
        uint256 poolBefore = usdc.balanceOf(address(pool));
        vm.prank(kpr);
        engine.liquidate(id);
        assertEq(usdc.balanceOf(kpr), 0); // nothing remaining: no bounty, the trader gets nothing
        assertEq(usdc.balanceOf(address(pool)) - poolBefore, 998.4e6); // the whole collateral to the pool
        // taken: reads as gone, and a second liquidation reverts
        assertFalse(engine.isLiquidatable(id));
        assertEq(engine.equityOf(id), 0);
        vm.expectRevert(PerpEngine.Unknown.selector);
        engine.liquidate(id);
    }

    /// fuzz: whatever the crash, a position at or below zero equity is liquidatable (both sides)
    function testFuzz_non_positive_equity_always_liquidatable(uint256 dropPct, bool long, uint256 lev) public {
        lev = bound(lev, 100, 200);
        dropPct = bound(dropPct, 1, 99);
        uint256 id = openAs(alice, ARS, long, 1_000e6, lev);
        post(ARS, long ? 100e8 * (100 - dropPct) / 100 : 100e8 * (100 + dropPct * 3) / 100);
        if (engine.equityOf(id) <= 0) assertTrue(engine.isLiquidatable(id));
    }

    function test_not_liquidatable_reverts() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        vm.expectRevert(PerpEngine.NotLiquidatable.selector);
        engine.liquidate(id);
    }

    function test_skew_funding_longs_pay_when_net_long() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        vm.warp(block.timestamp + 1 days);
        int256 idx = engine.fundingIndex(ARS);
        assertGt(idx, 0);
        // 100% skew, 0.1%/day at px 100: index = 1e15 · 100e8 · 86400 / 86400
        assertApproxEqRel(idx, int256(1e15) * 100e8, 1e12);
    }

    function test_upgrade_only_through_48h_timelock() public {
        PerpEngine next = new PerpEngine();
        vm.expectRevert();
        engine.upgradeToAndCall(address(next), "");
        bytes memory call = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (address(next), ""));
        vm.prank(admin);
        timelock.schedule(address(engine), 0, call, bytes32(0), bytes32(0), 48 hours);
        vm.prank(admin);
        vm.expectRevert();
        timelock.execute(address(engine), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        timelock.execute(address(engine), 0, call, bytes32(0), bytes32(0));
        assertEq(timelock.getMinDelay(), 48 hours);
    }
}

contract PoolTest is Base {
    address alice = makeAddr("alice");
    address lp1 = makeAddr("lp1");

    function setUp() public override {
        super.setUp();
        lp(lp1, 100_000e6);
    }

    function test_withdraw_immediate_without_window() public {
        uint256 s = pool.sharesOf(lp1);
        vm.prank(lp1);
        pool.requestWithdraw(s);
        assertApproxEqAbs(usdc.balanceOf(lp1), 100_000e6, 1);
    }

    function test_withdraw_queued_in_window_with_exposure_and_settles_after_result() public {
        openAs(alice, ARS, true, 500e6, 200);
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        uint256 s = pool.sharesOf(lp1) / 2;
        vm.prank(lp1);
        pool.requestWithdraw(s);
        assertEq(pool.requestCount(), 1);
        vm.expectRevert(LiquidityPool.WindowOpen.selector);
        pool.processWithdraw(0);
        post(ARS, 90e8); // the result posts → window closed
        pool.processWithdraw(0); // anyone can settle
        assertGt(usdc.balanceOf(lp1), 0);
    }

    function test_window_without_pool_exposure_does_not_queue() public {
        vm.prank(keeper);
        pool.openWindow(LIV, uint64(block.timestamp + 10 minutes));
        uint256 s = pool.sharesOf(lp1);
        vm.prank(lp1);
        pool.requestWithdraw(s);
        assertEq(pool.requestCount(), 0);
    }

    function test_window_max_15_minutes_and_ends_by_time() public {
        vm.prank(keeper);
        vm.expectRevert(LiquidityPool.BadWindow.selector);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes + 1));
        openAs(alice, ARS, true, 500e6, 200);
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        uint256 s = pool.sharesOf(lp1);
        vm.prank(lp1);
        pool.requestWithdraw(s);
        vm.warp(block.timestamp + 15 minutes);
        pool.processWithdraw(0);
    }

    function test_only_keeper_opens_windows() public {
        vm.expectRevert(LiquidityPool.NotKeeper.selector);
        pool.openWindow(ARS, uint64(block.timestamp + 60));
    }

    function test_nav_never_exceeds_cash() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        post(ARS, 80e8); // trader losing: unrealised loss not counted
        assertEq(pool.nav(), usdc.balanceOf(address(pool)));
        post(ARS, 150e8); // trader winning: NAV reduced
        assertLt(pool.nav(), usdc.balanceOf(address(pool)));
    }
}
