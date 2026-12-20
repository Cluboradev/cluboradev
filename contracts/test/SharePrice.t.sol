// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Tier2Invariants} from "./Invariants.t.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// N-115: the deep invariant run on CI (seed of run 48860673584) drove the pool's NAV to about zero
/// with trader streaks, then deposits minted ~4e41 shares and a full withdrawal overflowed. Deposits
/// are now refused below a share price floor, and the share maths is full precision.
contract SharePriceTest is Tier2Invariants {
    function _dep(uint256 a, uint256 amt) internal returns (bool ok) {
        try h.deposit(a, amt) {
            ok = true;
        } catch (bytes memory err) {
            assertEq(bytes4(err), LiquidityPool.SharePriceTooLow.selector);
        }
    }

    function test_N115_ci_counterexample_deposits_refused_withdrawals_work() public {
        h.deposit(7008, 3444);
        h.deposit(3714247997, 10346);
        h.deposit(60, 5344);
        h.deposit(261336857795280739940259080133145887410756, 500);
        h.deposit(6535, 518400);
        h.deposit(10000000000, 3717);
        h.open(192, 3598, true, 1e18, 85);
        h.open(99, 4900, true, 2935, 36);
        h.streak(1e16, 8000, true);
        h.streak(1e18, 10, true);
        h.streak(1075, 12200, true);
        h.streak(1650846592715355507503511296857162, type(uint256).max - 1, true);
        h.streak(64, 11440, true);
        uint256 refused;
        if (!_dep(21972205944176495950764815980129854210416431649222105748108003590586, 35467515474916)) ++refused;
        if (!_dep(30397512845215636670010087867082777552421467824045676777172809722, 1701550059243773889718995)) ++refused;
        if (!_dep(1e18, 158229679677815615)) ++refused;
        if (!_dep(172800, 1480)) ++refused;
        h.streak(1, 18962944960390351, false);
        assertEq(refused, 4, "every deposit after the collapse is refused");
        assertLe(pool.totalShares(), 1e30);
        invariant_withdrawals_never_permanently_blocked();
    }

    /// share counts stay bounded: at the floor a deposit mints at most amount * 1e12 shares
    function test_N115_floor_bounds_share_growth() public {
        h.deposit(0, 500_000e6);
        assertLe(pool.totalShares(), 500_000e6 * 1e12);
    }
}
