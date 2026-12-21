// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";
import {PerpEngine} from "../src/PerpEngine.sol";

/// N-135, from the 2026-12-21 review of 08ed7af (L-29): the marked value deposits are priced at counts what
/// traders owe up to the margin the engine holds, across all positions. A position past zero equity (bad
/// debt) can only repay its own margin, so while one is open a deposit pays for value that is not there.
/// With the maintenance margin at least the oracle's 15% move per post, one post cannot take a position that
/// was not liquidatable past zero, and the pool refuses deposits whenever maintenance is set lower.
contract DepositBadDebtTest is Base {
    address internal honest = makeAddr("honestLP");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal newLp = makeAddr("newLP");

    function setUp() public override {
        super.setUp();
        lp(honest, 100_000e6);
        vm.warp(block.timestamp + 10 minutes);
    }

    /// moves ARS down to px in allowed steps; after each step keepers liquidate what is liquidatable
    function _walkDown(uint256 id, uint256 px) internal returns (bool alive) {
        (uint256 cur,,) = oracle.priceOf(ARS);
        while (cur > px) {
            uint256 lo = (cur * 85 + 99) / 100;
            uint256 next = px < lo ? lo : px;
            vm.warp(block.timestamp + 10 minutes);
            postRaw(ARS, next);
            if (engine.isLiquidatable(id)) {
                engine.liquidate(id);
                return false;
            }
            (cur,,) = oracle.priceOf(ARS);
        }
        return true;
    }

    function _newLpPnl(uint256 id) internal returns (int256) {
        uint256 amt = 1_000_000e6;
        uint256 s = lp(newLp, amt);
        if (engine.isLiquidatable(id)) engine.liquidate(id); // the loss is realised after the deposit
        vm.prank(newLp);
        pool.requestWithdraw(s);
        return int256(usdc.balanceOf(newLp)) - int256(amt);
    }

    /// the review's attack: a position just above the liquidation line, one allowed 15% step down, a deposit
    /// before the liquidation. At 15% maintenance the step leaves its equity at zero or above: no bad debt,
    /// and the new LP pays nothing for it.
    function test_one_step_leaves_no_bad_debt_and_the_depositor_pays_nothing() public {
        openAs(bob, LIV, true, 1_000e6, 100); // unrelated position whose margin the marked value also counts
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        // 2x long at 15% maintenance: liquidatable under 0.85 * entry * ... = about 58.8% of entry
        assertTrue(_walkDown(id, 59e8), "still above the line");
        assertFalse(engine.isLiquidatable(id));
        vm.warp(block.timestamp + 10 minutes);
        postRaw(ARS, uint256(59e8) * 85 / 100 + 1); // one allowed 15% step, straight down
        assertTrue(engine.isLiquidatable(id));
        assertGe(engine.equityOf(id), 0, "no bad debt");
        int256 pnl = _newLpPnl(id);
        emit log_named_int("new LP pnl (USDC units)", pnl);
        assertGt(pnl, -1e6, "under 1 USDC: the funding the open positions owe, counted at deposit only");
    }

    /// fuzz: whatever the size, leverage and price the position stood at above the line, one allowed step
    /// leaves no bad debt
    function testFuzz_one_step_never_leaves_bad_debt(uint256 col, uint256 lev, uint256 px, bool long) public {
        col = bound(col, 10e6, 1_000e6);
        lev = bound(lev, 100, 200);
        uint256 id = openAs(alice, ARS, long, col, lev);
        (uint256 p0,,) = oracle.priceOf(ARS);
        if (long) {
            px = bound(px, p0 / 3, p0);
            if (!_walkDown(id, px)) return;
            vm.warp(block.timestamp + 10 minutes);
            (uint256 cur,,) = oracle.priceOf(ARS);
            postRaw(ARS, (cur * 85 + 99) / 100);
        } else {
            px = bound(px, p0, p0 * 3);
            (uint256 cur,,) = oracle.priceOf(ARS);
            while (cur < px) {
                uint256 next = cur * 115 / 100 < px ? cur * 115 / 100 : px;
                vm.warp(block.timestamp + 10 minutes);
                postRaw(ARS, next);
                if (engine.isLiquidatable(id)) return engine.liquidate(id);
                (cur,,) = oracle.priceOf(ARS);
            }
            vm.warp(block.timestamp + 10 minutes);
            postRaw(ARS, cur * 115 / 100);
        }
        assertGe(engine.equityOf(id), -2, "no bad debt beyond rounding");
    }

    function _setMaintenance(uint256 bps) internal {
        bytes memory data = abi.encodeCall(PerpEngine.setParams, (address(oracle), fees, bps, 1e15));
        vm.prank(admin);
        timelock.schedule(address(engine), 0, data, bytes32(0), bytes32(bps), 48 hours);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        timelock.execute(address(engine), 0, data, bytes32(0), bytes32(bps));
    }

    /// maintenance under the 15% move (a timelocked setParams can set it down to 2%): deposits are refused,
    /// withdrawals are not
    function test_deposits_refused_while_maintenance_is_under_the_move() public {
        _setMaintenance(1_000);
        fund(newLp, 1_000e6);
        vm.prank(newLp);
        vm.expectRevert(LiquidityPool.MaintenanceBelowMove.selector);
        pool.deposit(1_000e6);
        uint256 s = pool.sharesOf(honest);
        vm.prank(honest);
        pool.requestWithdraw(s);
        assertGt(usdc.balanceOf(honest), 0);
        _setMaintenance(1_500);
        assertGt(lp(newLp, 1_000e6), 0);
    }

    /// found by the depositor invariant: with no shares left and traders owed more than the pool's cash, the
    /// marked value is 0 and a first deposit would pay the traders' claims; it is refused (N-135)
    function test_no_deposit_into_a_pool_whose_cash_is_all_owed() public {
        uint256 id = openAs(alice, ARS, true, 1_000e6, 200);
        uint256 s = pool.sharesOf(honest);
        vm.prank(honest);
        pool.requestWithdraw(s); // leaves what the trader is owed now
        assertEq(pool.totalShares(), 0);
        post(ARS, 300e8); // the trader's claim grows past the cash left
        assertGt(engine.traderClaim(), int256(usdc.balanceOf(address(pool))));
        fund(newLp, 1_000_000e6);
        vm.prank(newLp);
        vm.expectRevert(LiquidityPool.SharePriceTooLow.selector);
        pool.deposit(1_000_000e6);
        vm.prank(alice);
        engine.close(id); // the trader is paid what the pool holds
        assertEq(usdc.balanceOf(address(pool)), 0);
        assertGt(lp(newLp, 1_000_000e6), 0, "a fresh start once nothing is owed");
    }
}
