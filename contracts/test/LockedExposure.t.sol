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
contract LockedExposureTest is Base {
    address internal informed = makeAddr("informedLP");
    address internal passive = makeAddr("passiveLP");
    address internal alice = makeAddr("trader");
    address internal griefer = makeAddr("griefer");
    address internal newLp = makeAddr("newLP");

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
        vm.expectRevert(LiquidityPool.WindowOpen.selector);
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

    /// a queued request waits only for the locks that had started when it was made: the club's next
    /// match does not hold it again
    function test_request_does_not_wait_for_a_later_lock() public {
        _kickoffWithExposure();
        uint256 r = _request(informed);
        post(ARS, 115e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 2 hours); // the next lock may start 1 hour after the last one ended
        lockClub(ARS, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        assertTrue(oracle.locked(ARS));
        assertTrue(pool.withdrawReady(r));
        pool.processWithdraw(r);
        assertGt(usdc.balanceOf(informed), 0);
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
