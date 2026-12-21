// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// N-133 (audit 2026-12-21, M-1 and M-2): deposits are priced at the marked value, which counts
/// traders' unrealised losses, and refused while a result is public but not yet priced (a result
/// window or a match lock on a club the pool holds exposure on). The two attacks found by the audit
/// are kept here as tests that must no longer gain.
contract DepositPricingTest is Base {
    address internal honest = makeAddr("honestLP");
    address internal alice = makeAddr("trader");
    address internal atk = makeAddr("attacker");

    function setUp() public override {
        super.setUp();
        lp(honest, 100_000e6);
        vm.warp(block.timestamp + 10 minutes);
    }

    // ───────────── M-1: deposit, liquidate, withdraw in one transaction ─────────────

    function _losingPosition() internal returns (uint256 posId) {
        posId = openAs(alice, ARS, true, 1_000e6, 200); // 2,000 notional long, within the 2% cap
        post(ARS, 54e8); // -46%: trader net losing, liquidatable
        assertTrue(engine.isLiquidatable(posId));
        assertLt(engine.traderClaim(), 0);
    }

    /// control: the honest LP gets the realised loss
    function test_control_liquidation_gain_goes_to_the_lp() public {
        uint256 posId = _losingPosition();
        engine.liquidate(posId);
        uint256 s = pool.sharesOf(honest);
        vm.prank(honest);
        pool.requestWithdraw(s);
        assertGt(usdc.balanceOf(honest), 100_000e6 + 800e6);
    }

    /// the audit's M-1 attack no longer gains: the deposit is priced with the loss already counted
    function test_jit_deposit_before_liquidation_does_not_gain() public {
        uint256 posId = _losingPosition();
        uint256 big = 1_000_000e6;
        fund(atk, big);
        vm.startPrank(atk);
        uint256 s = pool.deposit(big);
        uint256 before = usdc.balanceOf(atk);
        engine.liquidate(posId); // the bounty is the liquidator's own fee, not LP value
        uint256 bounty = usdc.balanceOf(atk) - before;
        pool.requestWithdraw(s); // no window open: immediate
        vm.stopPrank();
        int256 lpPnl = int256(usdc.balanceOf(atk)) - int256(big) - int256(bounty);
        assertLe(lpPnl, 1, "a same-block deposit and redemption never gains");
        uint256 s2 = pool.sharesOf(honest);
        vm.prank(honest);
        pool.requestWithdraw(s2);
        assertGt(usdc.balanceOf(honest), 100_000e6 + 800e6, "the honest LP keeps the realised loss");
    }

    function test_depositNav_counts_unrealised_losses() public {
        _losingPosition();
        uint256 bal = usdc.balanceOf(address(pool));
        uint256 due = uint256(-engine.traderClaim());
        assertEq(pool.nav(), bal, "redemptions stay cautious");
        assertEq(pool.depositNav(), bal + due, "deposits count the loss");
    }

    function test_depositNav_caps_losses_at_the_margin_held() public {
        _losingPosition();
        post(ARS, 46e8);
        post(ARS, 40e8);
        post(ARS, 34e8); // past the margin: the pool can collect at most the collateral
        uint256 due = uint256(-engine.traderClaim());
        assertGt(due, engine.totalCollateral());
        assertEq(pool.depositNav(), usdc.balanceOf(address(pool)) + engine.totalCollateral());
    }

    function test_depositNav_equals_nav_when_traders_are_owed() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        post(ARS, 130e8);
        assertGt(engine.traderClaim(), 0);
        assertEq(pool.depositNav(), pool.nav());
    }

    // ───────────── M-2: deposit while the result is public but not priced ─────────────

    function _windowWithExposure() internal {
        openAs(alice, ARS, true, 1_000e6, 200);
        post(ARS, 130e8); // trader ahead
        lockClub(ARS, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        vm.prank(keeper);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
    }

    /// the audit's M-2 attack: the deposit is now refused while the window is open
    function test_deposit_refused_while_a_result_window_is_open() public {
        _windowWithExposure();
        fund(atk, 1_000_000e6);
        vm.prank(atk);
        vm.expectRevert(LiquidityPool.WindowOpen.selector);
        pool.deposit(1_000_000e6);
    }

    /// the same attack entered earlier, during the match: refused while the lock holds
    function test_deposit_refused_during_a_match_lock_with_exposure() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        lockClub(ARS, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        fund(atk, 10_000e6);
        vm.prank(atk);
        vm.expectRevert(LiquidityPool.MatchLocked.selector);
        pool.deposit(10_000e6);
    }

    function test_deposit_allowed_when_the_locked_club_has_no_exposure() public {
        lockClub(LIV, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        fund(atk, 10_000e6);
        vm.prank(atk);
        assertGt(pool.deposit(10_000e6), 0);
    }

    /// once the result is priced and the lock released, deposits open again, at the new value
    function test_deposit_allowed_again_once_the_result_is_priced() public {
        _windowWithExposure();
        post(ARS, 100e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 15 minutes);
        fund(atk, 10_000e6);
        vm.prank(atk);
        assertGt(pool.deposit(10_000e6), 0);
    }

    /// withdrawals are never refused by N-133: during a lock without a window they settle at once
    function test_withdrawals_still_open_during_a_match_lock() public {
        openAs(alice, ARS, true, 1_000e6, 200);
        lockClub(ARS, uint64(block.timestamp), uint64(block.timestamp + 6 days));
        uint256 s = pool.sharesOf(honest);
        vm.prank(honest);
        pool.requestWithdraw(s); // never refused: queued during the lock (N-135)
        assertEq(pool.sharesOf(honest), 0);
        assertEq(pool.requestCount(), 1);
        post(ARS, 100e8);
        releaseClub(ARS);
        pool.processWithdraw(0);
        assertGt(usdc.balanceOf(honest), 0);
    }

    /// M-2 control from the audit, unchanged: without an attacker the honest LP keeps the result
    function test_control_window_result_goes_to_the_lp() public {
        _windowWithExposure();
        uint256 n0 = pool.nav();
        post(ARS, 100e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 15 minutes);
        assertGt(pool.nav(), n0);
    }
}
