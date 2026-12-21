// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// @dev Owner-approved changes N-091 (match lock, queued closes) and N-092 (on-chain price limits),
///      with the audit's attack routes as regression tests (audit 2026-12-10, F-1 and F-2).
contract OracleLimitsTest is Base {
    function test_interval_is_a_deploy_setting_within_bounds() public {
        vm.expectRevert(bytes("interval"));
        new ClubOracle(signerA, signerB, 0, 1 hours);
        vm.expectRevert(bytes("interval"));
        new ClubOracle(signerA, signerB, 1 hours + 1, 1 hours);
        // a test-chain oracle at 30 seconds: TooSoon at 29 s, accepted at 30 s
        ClubOracle o = new ClubOracle(signerA, signerB, 30, 60);
        assertEq(o.MIN_POST_INTERVAL(), 30);
        (bytes memory a, bytes memory b) = sigs(o.postDigest(ARS, 100e8, 1));
        o.post(ARS, 100e8, 1, a, b);
        vm.warp(block.timestamp + 29);
        (a, b) = sigs(o.postDigest(ARS, 110e8, 2));
        vm.expectRevert(ClubOracle.TooSoon.selector);
        o.post(ARS, 110e8, 2, a, b);
        vm.warp(block.timestamp + 1);
        o.post(ARS, 110e8, 2, a, b);
        (, uint64 at,) = o.priceOf(ARS);
        assertEq(at, block.timestamp);
    }

    function test_lock_gap_is_a_deploy_setting_within_bounds() public {
        vm.expectRevert(bytes("gap"));
        new ClubOracle(signerA, signerB, 30, 0);
        vm.expectRevert(bytes("gap"));
        new ClubOracle(signerA, signerB, 30, 1 days + 1);
        assertEq(oracle.MIN_UNLOCKED_GAP(), 1 hours); // the Base fixture: the mainnet value
        // a test-chain oracle with a 60-second gap: a released lock may be set again 60 s later
        ClubOracle o = new ClubOracle(signerA, signerB, 30, 60);
        uint64 t = uint64(block.timestamp);
        (bytes memory a, bytes memory b) = sigs(o.lockDigest(ARS, t, t + 1 hours, 1));
        o.setLock(ARS, t, t + 1 hours, 1, a, b);
        vm.warp(block.timestamp + 10);
        (a, b) = sigs(o.lockDigest(ARS, 0, 0, 2));
        o.setLock(ARS, 0, 0, 2, a, b); // released at t + 10
        vm.warp(block.timestamp + 59);
        uint64 now_ = uint64(block.timestamp);
        (a, b) = sigs(o.lockDigest(ARS, now_, now_ + 1 hours, 3));
        vm.expectRevert(ClubOracle.BadLock.selector);
        o.setLock(ARS, now_, now_ + 1 hours, 3, a, b);
        vm.warp(block.timestamp + 1);
        now_ = uint64(block.timestamp);
        (a, b) = sigs(o.lockDigest(ARS, now_, now_ + 1 hours, 3));
        o.setLock(ARS, now_, now_ + 1 hours, 3, a, b);
        assertTrue(o.locked(ARS));
        // the mainnet oracle refuses the same re-lock within its hour
        lockClub(LIV, uint64(block.timestamp), uint64(block.timestamp + 1 hours));
        vm.warp(block.timestamp + 10);
        lockClub(LIV, 0, 0);
        vm.warp(block.timestamp + 60);
        uint64 n2 = uint64(block.timestamp);
        (, , uint64 ln,) = oracle.lockOf(LIV);
        (a, b) = sigs(oracle.lockDigest(LIV, n2, n2 + 1 hours, ln + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(LIV, n2, n2 + 1 hours, ln + 1, a, b);
    }

    function test_post_moves_at_most_15_percent() public {
        vm.warp(block.timestamp + 10 minutes);
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, 115e8 + 1, 2));
        vm.expectRevert(ClubOracle.MoveTooLarge.selector);
        oracle.post(ARS, 115e8 + 1, 2, a, b);
        (a, b) = sigs(oracle.postDigest(ARS, 85e8 - 1, 2));
        vm.expectRevert(ClubOracle.MoveTooLarge.selector);
        oracle.post(ARS, 85e8 - 1, 2, a, b);
        postRaw(ARS, 85e8); // exactly -15% is allowed
        vm.warp(block.timestamp + 10 minutes);
        postRaw(ARS, 97.75e8); // exactly +15%
    }

    function test_one_post_per_club_per_10_minutes() public {
        vm.warp(block.timestamp + 10 minutes - 1);
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, 101e8, 2));
        vm.expectRevert(ClubOracle.TooSoon.selector);
        oracle.post(ARS, 101e8, 2, a, b);
        vm.warp(block.timestamp + 1);
        oracle.post(ARS, 101e8, 2, a, b);
        // the interval is per club: another club posts at once
        vm.warp(block.timestamp + 10 minutes);
        postRaw(LIV, 110e8);
        postRaw(LAL, 90e8);
    }

    /// F-2 regression (the independent check's PoC): 33 posts of +15% in one block used to move a
    /// price 100x. Now the second post in the block reverts, and an hour moves a price at most ~2.3x.
    function test_F2_many_posts_in_one_block_now_fail() public {
        vm.warp(block.timestamp + 10 minutes);
        postRaw(ARS, 115e8);
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, 132.25e8, rid[ARS] + 1));
        vm.expectRevert(ClubOracle.TooSoon.selector);
        oracle.post(ARS, 132.25e8, rid[ARS] + 1, a, b);
        // fastest possible ramp for an hour: six steps of 15%
        for (uint256 i; i < 5; ++i) {
            vm.warp(block.timestamp + 10 minutes);
            (uint256 px,,) = oracle.priceOf(ARS);
            postRaw(ARS, px * 115 / 100);
        }
        (uint256 end,,) = oracle.priceOf(ARS);
        assertLt(end, 100e8 * 232 / 100);
    }

    /// F-2 regression (the audit's PoC): one 100x post that drained the pool is refused
    function test_F2_one_100x_post_refused() public {
        vm.warp(block.timestamp + 10 minutes);
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, 100e8 * 100, 2));
        vm.expectRevert(ClubOracle.MoveTooLarge.selector);
        oracle.post(ARS, 100e8 * 100, 2, a, b);
    }

    function test_first_post_is_free() public {
        bytes32 newClub = keccak256("fb:new");
        postRaw(newClub, 1_234e8);
        (uint256 px,,) = oracle.priceOf(newClub);
        assertEq(px, 1_234e8);
    }
}

contract LockRulesTest is Base {
    function test_lock_needs_both_signers_and_a_newer_nonce() public {
        bytes32 d = oracle.lockDigest(ARS, uint64(block.timestamp + 1 hours), uint64(block.timestamp + 3 hours), 1);
        (bytes memory a,) = sigs(d);
        vm.expectRevert(ClubOracle.BadSignature.selector);
        oracle.setLock(ARS, uint64(block.timestamp + 1 hours), uint64(block.timestamp + 3 hours), 1, a, a);
        (bytes memory a2, bytes memory b2) = sigs(d);
        oracle.setLock(ARS, uint64(block.timestamp + 1 hours), uint64(block.timestamp + 3 hours), 1, a2, b2);
        vm.expectRevert(ClubOracle.NotMonotonic.selector);
        oracle.setLock(ARS, uint64(block.timestamp + 1 hours), uint64(block.timestamp + 3 hours), 1, a2, b2);
    }

    function test_lock_takes_effect_at_kickoff_and_ends_by_release_or_time() public {
        uint64 ko = uint64(block.timestamp + 1 hours);
        lockClub(ARS, ko, ko + 4 hours);
        assertFalse(oracle.locked(ARS));
        vm.warp(ko);
        assertTrue(oracle.locked(ARS));
        releaseClub(ARS);
        assertFalse(oracle.locked(ARS));
        // a lock that is never released ends at its end time
        vm.warp(block.timestamp + 2 hours);
        lockClub(LIV, uint64(block.timestamp), uint64(block.timestamp + 1 hours));
        assertTrue(oracle.locked(LIV));
        vm.warp(block.timestamp + 1 hours);
        assertFalse(oracle.locked(LIV));
    }

    function test_lock_at_most_6_days() public {
        uint64 ko = uint64(block.timestamp + 1 hours);
        (,, uint64 n,) = oracle.lockOf(ARS);
        (bytes memory a, bytes memory b) = sigs(oracle.lockDigest(ARS, ko, ko + 6 days + 1, n + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(ARS, ko, ko + 6 days + 1, n + 1, a, b);
        lockClub(ARS, ko, ko + 6 days);
    }

    function test_active_lock_keeps_its_start_and_cannot_pass_6_days() public {
        uint64 ko = uint64(block.timestamp);
        lockClub(ARS, ko, ko + 4 hours);
        vm.warp(block.timestamp + 3 hours);
        lockClub(ARS, ko, ko + 8 hours); // a late result: extended
        (,, uint64 n,) = oracle.lockOf(ARS);
        (bytes memory a, bytes memory b) = sigs(oracle.lockDigest(ARS, ko + 1, ko + 8 hours, n + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(ARS, ko + 1, ko + 8 hours, n + 1, a, b); // cannot restart the clock
        (a, b) = sigs(oracle.lockDigest(ARS, ko, ko + 6 days + 1, n + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(ARS, ko, ko + 6 days + 1, n + 1, a, b);
    }

    function test_at_least_1_hour_unlocked_between_locks() public {
        uint64 ko = uint64(block.timestamp);
        lockClub(ARS, ko, ko + 2 hours);
        vm.warp(block.timestamp + 1 hours);
        releaseClub(ARS);
        uint64 releasedAt = uint64(block.timestamp);
        (,, uint64 n,) = oracle.lockOf(ARS);
        (bytes memory a, bytes memory b) = sigs(oracle.lockDigest(ARS, releasedAt + 1 hours - 1, releasedAt + 3 hours, n + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(ARS, releasedAt + 1 hours - 1, releasedAt + 3 hours, n + 1, a, b);
        lockClub(ARS, releasedAt + 1 hours, releasedAt + 3 hours);
        // the same after a lock that ran out instead of being released
        vm.warp(releasedAt + 3 hours);
        (,, n,) = oracle.lockOf(ARS);
        (a, b) = sigs(oracle.lockDigest(ARS, uint64(block.timestamp), uint64(block.timestamp + 2 hours), n + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(ARS, uint64(block.timestamp), uint64(block.timestamp + 2 hours), n + 1, a, b);
    }

    function test_pending_lock_can_be_moved_or_cancelled() public {
        uint64 ko = uint64(block.timestamp + 1 days);
        lockClub(ARS, ko, ko + 4 hours);
        lockClub(ARS, ko + 2 days, ko + 2 days + 4 hours); // postponed
        (uint64 start,,,) = oracle.lockOf(ARS);
        assertEq(start, ko + 2 days);
        releaseClub(ARS); // cancelled: no gap is owed
        lockClub(ARS, uint64(block.timestamp), uint64(block.timestamp + 1 hours));
        assertTrue(oracle.locked(ARS));
    }

    function test_lock_not_more_than_30_days_ahead() public {
        uint64 s = uint64(block.timestamp + 30 days + 1);
        (,, uint64 n,) = oracle.lockOf(ARS);
        (bytes memory a, bytes memory b) = sigs(oracle.lockDigest(ARS, s, s + 1 hours, n + 1));
        vm.expectRevert(ClubOracle.BadLock.selector);
        oracle.setLock(ARS, s, s + 1 hours, n + 1, a, b);
    }
}

contract EngineLockTest is Base {
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address lpA = makeAddr("lp");
    address kpr = makeAddr("kpr");

    function setUp() public override {
        super.setUp();
        lp(lpA, 100_000e6);
        vm.warp(block.timestamp + 10 minutes); // first result posts need no wait
    }

    function _kickoff(bytes32 club) internal {
        lockClub(club, uint64(block.timestamp), uint64(block.timestamp + 4 hours));
    }

    function test_no_new_positions_while_locked() public {
        _kickoff(ARS);
        fund(alice, 1_000e6);
        vm.prank(alice);
        vm.expectRevert(PerpEngine.Locked.selector);
        engine.open(ARS, true, 1_000e6, 200);
        // other clubs trade as normal
        openAs(alice, LIV, true, 100e6, 100);
    }

    function test_close_while_locked_is_queued_and_settles_at_the_post_result_price() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200); // margin 998.4, notional 1,996.8 at 100
        _kickoff(ARS);
        vm.prank(alice);
        engine.close(id);
        assertTrue(engine.closeQueued(id));
        assertEq(usdc.balanceOf(alice), 0); // nothing paid at the frozen price
        uint256[] memory q = engine.pendingCloses();
        assertEq(q.length, 1);
        vm.prank(alice);
        vm.expectRevert(PerpEngine.Queued.selector); // no second request, no withdrawal of the request
        engine.close(id);
        vm.expectRevert(PerpEngine.Locked.selector);
        engine.settle(id); // not before the lock is over
        // full time: a loss for Arsenal, posted (two steps), then the lock is released
        post(ARS, 80e8);
        releaseClub(ARS);
        vm.prank(bob);
        engine.settle(id); // anyone may settle; the owner is paid
        assertApproxEqAbs(usdc.balanceOf(alice), 998.4e6 - 399.36e6, 0.05e6); // -20% x 2x
        assertEq(usdc.balanceOf(bob), 0);
        assertFalse(engine.closeQueued(id));
        assertEq(engine.pendingCloses().length, 0);
        vm.expectRevert(PerpEngine.NotQueued.selector);
        engine.settle(id);
    }

    function test_liquidations_keep_working_while_locked_and_clear_a_queued_close() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        post(ARS, 55e8);
        _kickoff(ARS);
        vm.prank(alice);
        engine.close(id); // queued
        assertTrue(engine.isLiquidatable(id));
        vm.prank(kpr);
        engine.liquidate(id);
        assertFalse(engine.closeQueued(id));
        assertEq(engine.pendingCloses().length, 0);
    }

    function test_lock_does_not_pause_lp_withdrawals() public {
        _kickoff(ARS);
        vm.prank(lpA);
        pool.requestWithdraw(1e6); // no pool result window open: paid at once
    }

    /// F-1 regression, route 1 (audit PoC): after full time the result is public but not yet posted.
    /// Opening then at the frozen price is now refused: the club has been locked since kickoff.
    function test_F1_open_after_full_time_now_fails() public {
        _kickoff(ARS);
        vm.warp(block.timestamp + 2 hours); // full time
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        fund(alice, 1_000e6);
        vm.prank(alice);
        vm.expectRevert(PerpEngine.Locked.selector);
        engine.open(ARS, true, 1_000e6, 200);
    }

    /// F-1 regression, route 2 (independent check's PoC): long both clubs before kickoff, then after
    /// full time close the loser at the frozen price and keep the winner. The loser's close is now
    /// queued and settles at the post-result price, so the trade has no edge.
    function test_F1_close_loser_at_frozen_price_now_fails() public {
        uint256 navBefore = pool.nav();
        uint256 a = openAs(alice, ARS, true, 1_000e6, 200);
        uint256 b = openAs(alice, LIV, true, 1_000e6, 200);
        _kickoff(ARS);
        _kickoff(LIV);
        vm.warp(block.timestamp + 2 hours); // full time: Arsenal won, Liverpool lost
        vm.prank(alice);
        engine.close(b); // queued, not paid at the frozen 100
        assertEq(usdc.balanceOf(alice), 0);
        post(ARS, 107e8);
        post(LIV, 93e8);
        releaseClub(ARS);
        releaseClub(LIV);
        engine.settle(b);
        vm.prank(alice);
        engine.close(a);
        // +7% on one, -7% on the other, both at 2x: only the fees are lost, no edge on the pool
        uint256 out = usdc.balanceOf(alice);
        assertLe(out, 2_000e6);
        assertGe(pool.nav() + 1, navBefore); // the pool lost nothing (it gained the loser's 7%)
    }

    /// N-111 (audit 2026-12-11 L-13): a result window stays open while the club's lock holds, so a
    /// result that moves more than one 15% step is fully priced before a queued LP request settles.
    function test_L13_window_held_until_the_lock_is_released() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        _kickoff(ARS);
        vm.warp(block.timestamp + 2 hours); // full time
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        vm.prank(lpA);
        pool.requestWithdraw(10_000e6 * 1e6 / 1e6);
        uint256 r = pool.requestCount() - 1;
        postRaw(ARS, 85e8); // first of two steps (-30%): before N-111 this closed the window
        vm.warp(block.timestamp + 20 minutes); // and so did the 15 minutes
        vm.expectRevert(LiquidityPool.WindowOpen.selector);
        pool.processWithdraw(r);
        post(ARS, 70e8); // converged
        releaseClub(ARS);
        uint256 navAfter = pool.nav();
        uint256 sharesBefore = pool.totalShares();
        (, uint256 shares,,,) = pool.requests(r);
        pool.processWithdraw(r);
        // settled at the fully priced NAV
        assertApproxEqAbs(usdc.balanceOf(lpA), shares * navAfter / sharesBefore, 2);
    }

    /// N-113 (independent check of 4fb55ad, L-13b): a queued request waits for every window open
    /// when it was made, not only the latest-ending one; it settles at the fully priced NAV.
    function test_L13b_request_waits_for_every_open_window() public {
        openAs(alice, ARS, false, 1_000e6, 200);
        openAs(alice, LIV, true, 100e6, 100);
        uint64 t0 = uint64(block.timestamp);
        lockClub(ARS, t0, t0 + 6 days);
        lockClub(LIV, t0 + 5 minutes, t0 + 6 days);
        vm.warp(t0 + 2 hours);
        vm.prank(keeper);
        uint256 wA = pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        vm.warp(block.timestamp + 5 minutes);
        vm.prank(keeper);
        pool.openWindow(LIV, uint64(block.timestamp + 15 minutes));
        vm.prank(lpA);
        pool.requestWithdraw(50_000e6);
        uint256 r = pool.requestCount() - 1;
        postRaw(ARS, 85e8); // first of two steps; Arsenal still locked
        postRaw(LIV, 101e8);
        releaseClub(LIV);
        vm.warp(block.timestamp + 16 minutes);
        assertFalse(pool.windowClosed(wA));
        assertFalse(pool.withdrawReady(r));
        vm.expectRevert(LiquidityPool.WindowOpen.selector);
        pool.processWithdraw(r); // the checker's PoC paid here
        post(ARS, 70e8);
        releaseClub(ARS);
        assertTrue(pool.withdrawReady(r));
        uint256 navAfter = pool.nav();
        uint256 total = pool.totalShares();
        (, uint256 shares,,,) = pool.requests(r);
        pool.processWithdraw(r);
        assertApproxEqAbs(usdc.balanceOf(lpA), shares * navAfter / total, 2); // fully priced
    }

    /// N-113 (I-10): a closed window stays closed when its club's next match is locked
    function test_window_not_reopened_by_the_next_lock() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        _kickoff(ARS);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(keeper);
        uint256 w = pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        post(ARS, 90e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 20 minutes);
        assertTrue(pool.windowClosed(w));
        // the next match, two days later
        vm.warp(block.timestamp + 2 days);
        _kickoff(ARS);
        assertTrue(oracle.locked(ARS));
        assertTrue(pool.windowClosed(w));
        vm.prank(lpA);
        pool.requestWithdraw(1e6); // no window from this match yet, but the lock queues it (N-135)
        uint256 r = pool.requestCount() - 1;
        assertFalse(pool.withdrawReady(r));
        // the old window never holds it: once this match is priced and released it settles
        post(ARS, 95e8);
        releaseClub(ARS);
        assertTrue(pool.windowClosed(w));
        assertTrue(pool.withdrawReady(r));
        pool.processWithdraw(r);
    }

    /// N-111 (audit 2026-12-11 M-1): a lock set to its 6-day cap holds through a worker outage; no
    /// open and no settle at the pre-result price until the worker releases it after the post.
    function test_M1_lock_at_the_cap_holds_through_an_outage() public {
        uint256 loser = openAs(bob, ARS, true, 1_000e6, 200);
        uint64 t0 = uint64(block.timestamp);
        lockClub(ARS, t0, t0 + 6 days);
        vm.prank(bob);
        engine.close(loser); // queued during the match
        vm.warp(t0 + 9 hours); // worker down since the match; result public, not posted
        fund(alice, 1_000e6);
        vm.prank(alice);
        vm.expectRevert(PerpEngine.Locked.selector);
        engine.open(ARS, true, 1_000e6, 200);
        vm.expectRevert(PerpEngine.Locked.selector);
        engine.settle(loser);
        // the worker returns: posts the result (a loss for Arsenal) and releases
        post(ARS, 80e8);
        releaseClub(ARS);
        engine.settle(loser);
        // the leveraged loss is taken (-20% x 2x, less 9 hours of the rate between longs and shorts)
        assertLt(usdc.balanceOf(bob), 599.1e6);
        assertGt(usdc.balanceOf(bob), 590e6);
    }
}

contract EngineParamBoundsTest is Base {
    function _schedule(bytes memory data) internal {
        vm.prank(admin);
        timelock.schedule(address(engine), 0, data, bytes32(0), bytes32(0), 48 hours);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        timelock.execute(address(engine), 0, data, bytes32(0), bytes32(0));
    }

    function test_setParams_floors_and_ceilings() public {
        bytes memory low = abi.encodeCall(PerpEngine.setParams, (address(oracle), fees, 199, 1e15));
        vm.prank(admin);
        timelock.schedule(address(engine), 0, low, bytes32(0), bytes32(0), 48 hours);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        vm.expectRevert(); // BadParam, bubbled through the timelock
        timelock.execute(address(engine), 0, low, bytes32(0), bytes32(0));
        _schedule(abi.encodeCall(PerpEngine.setParams, (address(oracle), fees, 2_500, 1e16)));
        assertEq(engine.maintenanceBps(), 2_500);
        bytes memory tooMuch = abi.encodeCall(PerpEngine.setParams, (address(oracle), fees, 1_000, 1e16 + 1));
        vm.prank(admin);
        timelock.schedule(address(engine), 0, tooMuch, bytes32(0), bytes32(uint256(1)), 48 hours);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        vm.expectRevert();
        timelock.execute(address(engine), 0, tooMuch, bytes32(0), bytes32(uint256(1)));
        bytes memory zero = abi.encodeCall(PerpEngine.setParams, (address(0), fees, 1_000, 1e15));
        vm.prank(admin);
        timelock.schedule(address(engine), 0, zero, bytes32(0), bytes32(uint256(2)), 48 hours);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        vm.expectRevert();
        timelock.execute(address(engine), 0, zero, bytes32(0), bytes32(uint256(2)));
    }
}
