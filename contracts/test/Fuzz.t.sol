// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";

contract FixedDiscount {
    uint256 public d;

    constructor(uint256 _d) {
        d = _d;
    }

    function feeDiscountBps(address) external view returns (uint256) {
        return d;
    }
}

/// @dev Stateless fuzz tests on the maths and the limits (audit 2026-12-11, C checklist; N-111).
///      The stateful invariants are in Invariants.t.sol.
contract FuzzTest is Base {
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal lpA = makeAddr("lp");

    function setUp() public override {
        super.setUp();
        lp(lpA, 100_000e6);
        vm.warp(block.timestamp + 10 minutes);
    }

    /// a post is accepted exactly when it is within ±15% of the last price and at least one post
    /// interval after it
    function testFuzz_post_accepted_iff_within_15pct_and_after_interval(uint256 px, uint256 dt) public {
        px = bound(px, 1, 300e8);
        dt = bound(dt, 0, 2 hours);
        (uint256 last, uint64 at,) = oracle.priceOf(ARS);
        vm.warp(uint256(at) + dt);
        bool ok = dt >= oracle.MIN_POST_INTERVAL() && px * 100 <= last * 115 && px * 100 >= last * 85;
        uint64 id = oracle.lastResultId(ARS) + 1;
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(ARS, px, id));
        try oracle.post(ARS, px, id, a, b) {
            assertTrue(ok, "accepted outside the limits");
            (uint256 now_,,) = oracle.priceOf(ARS);
            assertEq(now_, px);
        } catch {
            assertFalse(ok, "refused inside the limits");
        }
    }

    /// a new lock is accepted exactly when it ends after now and at most 6 days after its start
    function testFuzz_lock_length_bounded_by_6_days(uint256 dur) public {
        dur = bound(dur, 0, 8 days);
        uint64 s = uint64(block.timestamp);
        (bytes memory a, bytes memory b) = sigs(oracle.lockDigest(LIV, s, uint64(s + dur), 1));
        try oracle.setLock(LIV, s, uint64(s + dur), 1, a, b) {
            assertTrue(dur > 0 && dur <= oracle.MAX_LOCK(), "lock accepted outside 0 < d <= 6 days");
            assertTrue(oracle.locked(LIV));
        } catch {
            assertFalse(dur > 0 && dur <= oracle.MAX_LOCK(), "lock refused inside the limits");
        }
    }

    /// opening and closing at an unchanged price returns the margin: collateral less the 0.08% fee
    function testFuzz_open_close_unchanged_price_returns_collateral_less_fee(uint256 col, uint256 lev) public {
        col = bound(col, 1e6, 1_000e6); // notional ≤ 2,000: within the 2% club cap of a 100,000 pool
        lev = bound(lev, 100, 200);
        uint256 fee = engine.openingFee(alice, col, lev);
        uint256 id = openAs(alice, ARS, true, col, lev);
        vm.prank(alice);
        engine.close(id);
        assertApproxEqAbs(usdc.balanceOf(alice), col - fee, 1);
        assertLe(usdc.balanceOf(alice), col);
    }

    /// a long and a short of the same size: what one gains the other loses (no value made or lost
    /// by the engine apart from rounding), for any move the oracle accepts
    function testFuzz_long_short_symmetric(uint256 col, uint256 moveBps, bool up) public {
        col = bound(col, 1e6, 1_000e6);
        moveBps = bound(moveBps, 0, 1_500);
        uint256 l = openAs(alice, ARS, true, col, 200);
        uint256 s = openAs(bob, ARS, false, col, 200);
        int256 before = engine.equityOf(l) + engine.equityOf(s);
        vm.warp(block.timestamp + 10 minutes);
        postRaw(ARS, up ? 100e8 * (10_000 + moveBps) / 10_000 : 100e8 * (10_000 - moveBps) / 10_000);
        int256 afterMove = engine.equityOf(l) + engine.equityOf(s);
        assertApproxEqAbs(afterMove, before, 2);
    }

    /// whatever the staking contract answers (even above 100%), the opening fee is never above the
    /// base 0.08% and never makes the open fail
    function testFuzz_fee_never_above_base(uint256 col, uint256 lev, uint256 discount) public {
        col = bound(col, 1e6, 1_000e6);
        lev = bound(lev, 100, 200);
        uint256 base = engine.openingFee(alice, col, lev);
        FixedDiscount st = new FixedDiscount(discount);
        vm.prank(address(timelock));
        engine.setStaking(address(st));
        uint256 fee = engine.openingFee(alice, col, lev);
        assertLe(fee, base);
        if (discount >= 10_000) assertEq(fee, 0);
        openAs(alice, ARS, true, col, lev);
    }

    /// an LP who deposits and redeems straight away never gets back more than it put in
    function testFuzz_lp_round_trip_never_gains(uint256 a, uint256 b) public {
        a = bound(a, 1e6, 1_000_000e6);
        b = bound(b, 1, 1_000_000e6);
        lp(bob, b);
        uint256 s = lp(alice, a);
        vm.prank(alice);
        pool.requestWithdraw(s);
        assertLe(usdc.balanceOf(alice), a);
        assertApproxEqAbs(usdc.balanceOf(alice), a, a / 1e6 + 2); // and loses nothing beyond rounding
    }
}
