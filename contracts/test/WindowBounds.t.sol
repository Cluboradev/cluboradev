// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// N-114 (audit of 3af3f5e, L-14): the tracked window list is bounded, so a withdrawal's gas is
/// bounded however long the pool sits idle; well under the 32M gas cap of one transaction on
/// Arbitrum-style chains.
contract WindowBoundsTest is Base {
    address internal lpA = makeAddr("lpA");
    address internal alice = makeAddr("alice");
    uint256 internal constant TX_GAS_CAP = 32_000_000;

    function setUp() public override {
        super.setUp();
        lp(lpA, 100_000e6);
        vm.warp(block.timestamp + 10 minutes);
        openAs(alice, ARS, true, 100e6, 100);
        openAs(alice, LIV, false, 100e6, 100);
    }

    function _open(bytes32 club) internal returns (uint256) {
        vm.prank(keeper);
        return pool.openWindow(club, uint64(block.timestamp + 15 minutes));
    }

    /// 3,000 windows over a month with no withdrawal: never more than 128 tracked, and the first
    /// withdrawal afterwards costs about what it costs on a fresh pool
    function test_idle_pool_never_tracks_more_than_the_cap() public {
        uint256 maxTracked;
        for (uint256 i; i < 3000; ++i) {
            _open(i % 2 == 0 ? ARS : LIV);
            vm.warp(block.timestamp + 15 minutes); // each window ends; nobody withdraws
            if (pool.trackedWindows() > maxTracked) maxTracked = pool.trackedWindows();
        }
        assertLe(maxTracked, pool.MAX_TRACKED_WINDOWS());
        _open(ARS);
        vm.prank(lpA);
        uint256 g = gasleft();
        pool.requestWithdraw(1e6);
        uint256 used = g - gasleft();
        emit log_named_uint("requestWithdraw gas after 3,000 idle windows", used);
        assertLt(used, 3_000_000);
    }

    /// worst case: 128 windows all held open by a lock on a club with exposure
    function test_worst_case_withdrawal_gas_is_bounded() public {
        uint64 t0 = uint64(block.timestamp);
        lockClub(ARS, t0, t0 + 6 days);
        for (uint256 i; i < pool.MAX_TRACKED_WINDOWS(); ++i) {
            _open(ARS);
            vm.warp(block.timestamp + 1 minutes);
        }
        assertEq(pool.trackedWindows(), pool.MAX_TRACKED_WINDOWS());
        // the list is full of open windows: no 129th until some close
        vm.prank(keeper);
        vm.expectRevert(LiquidityPool.TooManyWindows.selector);
        pool.openWindow(ARS, uint64(block.timestamp + 15 minutes));
        vm.prank(lpA);
        uint256 g = gasleft();
        pool.requestWithdraw(1e6);
        uint256 reqGas = g - gasleft();
        assertFalse(pool.withdrawReady(0));
        g = gasleft();
        pool.withdrawReady(0);
        uint256 readyGas = g - gasleft();
        // result posted, lock released: everything closes; the request settles
        post(ARS, 90e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 16 minutes);
        g = gasleft();
        pool.processWithdraw(0);
        uint256 procGas = g - gasleft();
        emit log_named_uint("requestWithdraw gas, 128 open windows", reqGas);
        emit log_named_uint("withdrawReady gas, 128 open windows", readyGas);
        emit log_named_uint("processWithdraw gas, 128 closed windows", procGas);
        assertLt(reqGas, TX_GAS_CAP / 4);
        assertLt(readyGas, TX_GAS_CAP / 4);
        assertLt(procGas, TX_GAS_CAP / 4);
    }

    /// anyone can prune; a full list of closed windows is cleared and windows open again
    function test_public_prune_clears_closed_windows() public {
        uint64 t0 = uint64(block.timestamp);
        lockClub(ARS, t0, t0 + 6 days);
        for (uint256 i; i < pool.MAX_TRACKED_WINDOWS(); ++i) _open(ARS);
        post(ARS, 90e8);
        releaseClub(ARS);
        vm.warp(block.timestamp + 16 minutes);
        assertEq(pool.prune(1000), pool.MAX_TRACKED_WINDOWS()); // capped at 128 checks, all closed
        assertEq(pool.trackedWindows(), 0);
        _open(LIV);
        assertEq(pool.trackedWindows(), 1);
    }
}
