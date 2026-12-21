// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// N-135, from the 2026-12-21 review of 08ed7af:
/// - M-3: a withdrawal requested during a match lock on a club the pool holds exposure on is queued
///   and settles after the lock, so an LP who sees the score at minute 85 cannot leave at the
///   pre-result NAV while the LP who stays pays the whole loss;
/// - L-28: exposure under EXPOSURE_FLOOR_BPS of the pool's cash (a dust position) holds neither
///   deposits nor withdrawals.
/// N-136, from the 2026-12-21 review of 5f2d3e5:
/// - M-4: a queued request settles only when a withdrawal made at that moment would be paid at once,
///   so a ready request cannot be kept and cashed at minute 85 of a later match.
contract LockedExposureTest is Base {
    address internal informed = makeAddr("informedLP");
    address internal passive = makeAddr("passiveLP");
    address internal alice = makeAddr("trader");
    address internal griefer = makeAddr("griefer");
    address internal newLp = makeAddr("newLP");
    address internal bob = makeAddr("trader2");

    function setUp() public override {
        super.setUp();
        lp(informed, 50_000e6);
        lp(passive, 50_000e6);
        vm.warp(block.timestamp + 10 minutes);
    }

    function _kickoffWithExposure() internal {
        openAs(alice, ARS, true, 1_000e6, 200); // 2,000 notional long, inside the 2% cap
        lockClub(ARS, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        vm.warp(block.timestamp + 85 minutes); // minute 85: the score is public, the price is not
        assertTrue(oracle.locked(ARS));
    }

    function _fullTimeAndResult() internal {
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        post(ARS, 115e8); // the result: +15%, the pool (short) loses
        releaseClub(ARS); // converged
        vm.warp(block.timestamp + 16 minutes);
    }

    /// requests a full exit; returns the request id, or type(uint256).max when it was paid at once
    function _request(address who) internal returns (uint256) {
        uint256 n = pool.requestCount();
        uint256 s = pool.sharesOf(who);
        vm.prank(who);
        pool.requestWithdraw(s);
        return pool.requestCount() > n ? n : type(uint256).max;
    }

    function _pnl(address who) internal view returns (int256) {
        return int256(usdc.balanceOf(who)) - 50_000e6;
    }

    /// M-3: the review's attack (exit at minute 85, before any window) now waits for the lock and
    /// pays the same as the LP who stayed.
    function test_exit_during_the_lock_waits_and_shares_the_loss() public {
        _kickoffWithExposure();
        uint256 r = _request(informed);
        assertTrue(r != type(uint256).max, "queued, not paid at the pre-result NAV");
        assertEq(usdc.balanceOf(informed), 0);
        assertFalse(pool.withdrawReady(r));
        vm.expectRevert(LiquidityPool.MatchLocked.selector);
        pool.processWithdraw(r);
        _fullTimeAndResult();
        assertTrue(pool.withdrawReady(r));
        pool.processWithdraw(r);
        uint256 r2 = _request(passive);
        assertEq(r2, type(uint256).max, "after the lock and window: paid at once");
        assertLt(_pnl(passive), 0);
        assertApproxEqAbs(_pnl(informed), _pnl(passive), 2);
    }

    /// M-3 control: both exit after the result and share the loss (unchanged)
    function test_control_both_exit_after_the_result() public {
        _kickoffWithExposure();
        _fullTimeAndResult();
        assertEq(_request(informed), type(uint256).max);
        assertEq(_request(passive), type(uint256).max);
        assertLt(_pnl(passive), 0);
        assertApproxEqAbs(_pnl(informed), _pnl(passive), 2);
    }

    /// queues the informed LP during a small match on LIV, lets LIV's lock end (the request is then
    /// ready) and leaves the request unpaid; days later ARS kicks off with the pool short on it
    function _readyRequestThenLaterMatch(uint256 gap) internal returns (uint256 r) {
        openAs(bob, LIV, true, 200e6, 100);
        lockClub(LIV, uint64(block.timestamp), uint64(block.timestamp + 3 hours));
        vm.warp(block.timestamp + 1 minutes);
        r = _request(informed);
        assertTrue(r != type(uint256).max, "queued");
        releaseClub(LIV);
        assertTrue(pool.withdrawReady(r), "ready once LIV's lock ended");
        vm.warp(block.timestamp + gap);
        _kickoffWithExposure();
    }

    /// M-4: the ready request cannot be cashed at minute 85 of the later match (nor in its window);
    /// paid after the result, the informed LP shares the loss with the LP who stayed
    function test_ready_request_cannot_be_cashed_during_a_later_match() public {
        uint256 r = _readyRequestThenLaterMatch(2 days);
        assertFalse(pool.withdrawReady(r));
        vm.prank(informed);
        vm.expectRevert(LiquidityPool.MatchLocked.selector);
        pool.processWithdraw(r);
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        vm.prank(informed);
        vm.expectRevert(LiquidityPool.WindowOpen.selector);
        pool.processWithdraw(r);
        post(ARS, 115e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 16 minutes);
        assertTrue(pool.withdrawReady(r));
        pool.processWithdraw(r);
        assertEq(_request(passive), type(uint256).max);
        assertLt(_pnl(passive), 0);
        assertApproxEqAbs(_pnl(informed), _pnl(passive), 2);
    }

    /// M-4, overlapping matches: LIV's lock ends while ARS is at minute 85; the request made during
    /// LIV's match still waits for ARS
    function test_overlapping_matches_hold_the_request() public {
        openAs(bob, LIV, true, 200e6, 100);
        lockClub(LIV, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        uint256 r = _request(informed);
        assertTrue(r != type(uint256).max, "queued");
        vm.warp(block.timestamp + 30 minutes);
        _kickoffWithExposure(); // ARS kicks off later, while LIV is still locked
        releaseClub(LIV); // LIV's lock ends at ARS's minute 85
        assertFalse(pool.withdrawReady(r));
        vm.expectRevert(LiquidityPool.MatchLocked.selector);
        pool.processWithdraw(r);
        _fullTimeAndResult();
        pool.processWithdraw(r);
        assertEq(_request(passive), type(uint256).max);
        assertApproxEqAbs(_pnl(informed), _pnl(passive), 2);
    }

    /// a settled request is not ready again, and an unknown id is refused
    function test_done_and_unknown_requests() public {
        _kickoffWithExposure();
        uint256 r = _request(informed);
        _fullTimeAndResult();
        pool.processWithdraw(r);
        assertFalse(pool.withdrawReady(r));
        vm.expectRevert(LiquidityPool.Done.selector);
        pool.processWithdraw(r);
        vm.expectRevert(LiquidityPool.NoRequest.selector);
        pool.withdrawReady(r + 1);
        vm.expectRevert(LiquidityPool.NoRequest.selector);
        pool.processWithdraw(r + 1);
    }

    /// a request made during a lock settles by the lock's end at the latest (6 days), even if the
    /// worker never releases it
    function test_request_settles_by_the_lock_end() public {
        _kickoffWithExposure();
        uint256 r = _request(informed);
        vm.warp(block.timestamp + 6 days);
        assertFalse(oracle.locked(ARS));
        assertTrue(pool.withdrawReady(r));
        pool.processWithdraw(r);
    }

    /// a lock on a club the pool holds no exposure on queues nothing
    function test_lock_without_exposure_pays_at_once() public {
        lockClub(LAL, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        assertEq(_request(informed), type(uint256).max);
        assertGt(usdc.balanceOf(informed), 0);
    }

    /// L-28: the review's attack (0.001 USDC on the club before kick-off) no longer refuses deposits
    /// or holds withdrawals during the lock
    function test_dust_position_blocks_nothing() public {
        openAs(griefer, LAL, true, 1_000, 100);
        assertTrue(engine.netExposure(LAL) != 0);
        lockClub(LAL, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        uint256 s = lp(newLp, 50_000e6);
        assertGt(s, 0);
        assertEq(_request(informed), type(uint256).max);
    }

    /// L-28 edge: locked exposure at the floor holds deposits; just under it does not
    function test_floor_edge() public {
        // 0.1% of 100,000 cash = 100 USDC of exposure; 1x longs, so notional = margin less the fee
        uint256 cash = usdc.balanceOf(address(pool));
        uint256 floor = cash * pool.EXPOSURE_FLOOR_BPS() / 10_000;
        openAs(griefer, LAL, true, floor - 10e6, 100);
        lockClub(LAL, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        assertGt(lp(newLp, 1_000e6), 0, "under the floor: accepted");
        vm.warp(block.timestamp + 6 days + 2 hours);
        openAs(griefer, LAL, true, 200e6, 100);
        lockClub(LAL, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        fund(newLp, 1_000e6);
        vm.prank(newLp);
        vm.expectRevert(LiquidityPool.MatchLocked.selector);
        pool.deposit(1_000e6);
    }

    /// fuzz: whatever the exposure, during a lock either the floor is met and a request is queued
    /// (and a deposit refused), or it is not and the request is paid at once
    function testFuzz_floor_decides_queue_or_pay(uint256 collateral) public {
        collateral = bound(collateral, 1_000, 1_900e6);
        openAs(griefer, LAL, true, collateral, 100);
        lockClub(LAL, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        int256 e = engine.netExposure(LAL);
        uint256 exposure = e < 0 ? uint256(-e) : uint256(e);
        bool material = exposure * 10_000 >= usdc.balanceOf(address(pool)) * pool.EXPOSURE_FLOOR_BPS();
        uint256 r = _request(informed);
        assertEq(r != type(uint256).max, material);
    }
}
