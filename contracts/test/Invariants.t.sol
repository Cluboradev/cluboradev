// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Base, MockUSDC} from "./Base.t.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// @dev Random sequences of LP, trader, oracle, HOLD, match-lock, window and keeper actions.
contract Handler is Test {
    MockUSDC usdc;
    ClubOracle oracle;
    PerpEngine engine;
    LiquidityPool pool;
    uint256 keyA;
    uint256 keyB;
    address keeper;

    address[] public actors;
    bytes32[3] clubs;
    mapping(bytes32 => uint64) rid;
    uint256[] public posIds;
    uint256 public minted;
    uint256 public failedCloses;
    uint256 public failedLiquidations;
    uint256 public opened;
    uint256 public closed;
    uint256 public liquidated;
    uint256 public queued;
    uint256 public closesQueued;
    uint256 public settled;
    uint256 public failedSettles;
    uint256 public opensWhileLocked;
    uint256 public depositsWhileLocked;
    uint256 public redeemedWhileLocked;
    uint256 public paidWhileLocked; // queued requests paid while a lock with exposure held (N-136)
    uint256 public processed;
    uint256 public readyMismatch; // withdrawReady said one thing, processWithdraw did the other

    struct Config {
        MockUSDC usdc;
        ClubOracle oracle;
        PerpEngine engine;
        LiquidityPool pool;
        uint256 keyA;
        uint256 keyB;
        address keeper;
        bytes32[3] clubs;
        uint64[3] rids;
        bool promptKeepers; // keepers liquidate before every post and after time passes (N-135)
    }

    bool promptKeepers;

    constructor(Config memory cfg) {
        usdc = cfg.usdc;
        oracle = cfg.oracle;
        engine = cfg.engine;
        pool = cfg.pool;
        keyA = cfg.keyA;
        keyB = cfg.keyB;
        keeper = cfg.keeper;
        promptKeepers = cfg.promptKeepers;
        clubs = cfg.clubs;
        for (uint256 i; i < 3; ++i) rid[cfg.clubs[i]] = cfg.rids[i];
        for (uint256 i; i < 5; ++i) {
            address x = makeAddr(string(abi.encode("actor", i)));
            actors.push(x);
            vm.startPrank(x);
            usdc.approve(address(pool), type(uint256).max);
            usdc.approve(address(engine), type(uint256).max);
            vm.stopPrank();
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function posCount() external view returns (uint256) {
        return posIds.length;
    }

    function _mint(address to, uint256 amt) internal {
        usdc.mint(to, amt);
        minted += amt;
    }

    function deposit(uint256 a, uint256 amt) external {
        address x = actors[a % actors.length];
        amt = bound(amt, 1e6, 500_000e6);
        _mint(x, amt);
        bool lockedExposure = _lockedAboveFloor();
        vm.prank(x);
        pool.deposit(amt); // a refused deposit reverts the whole call, so nothing below runs
        if (lockedExposure) depositsWhileLocked++;
    }

    /// whether the pool's exposure on locked clubs is at least the pool's floor (N-135)
    function _lockedAboveFloor() internal view returns (bool) {
        uint256 sum;
        for (uint256 i; i < 3; ++i) {
            if (!oracle.locked(clubs[i])) continue;
            int256 e = engine.netExposure(clubs[i]);
            sum += e < 0 ? uint256(-e) : uint256(e);
        }
        return sum > 0 && sum * 10_000 >= usdc.balanceOf(address(pool)) * pool.EXPOSURE_FLOOR_BPS();
    }

    function requestWithdraw(uint256 a, uint256 frac) external {
        address x = actors[a % actors.length];
        uint256 s = pool.sharesOf(x) * bound(frac, 1, 100) / 100;
        if (s == 0) return;
        uint256 n = pool.requestCount();
        bool lockedExposure = _lockedAboveFloor();
        vm.prank(x);
        pool.requestWithdraw(s);
        if (pool.requestCount() > n) queued++;
        else if (lockedExposure) redeemedWhileLocked++;
    }

    function processWithdraw(uint256 r) external {
        uint256 n = pool.requestCount();
        if (n == 0) return;
        r = r % n;
        (,,, bool done,) = pool.requests(r);
        if (done) return;
        bool ready = pool.withdrawReady(r);
        bool lockedExposure = _lockedAboveFloor();
        // tried whether ready or not: a payment while a lock with exposure holds is what must never happen
        try pool.processWithdraw(r) {
            processed++;
            if (lockedExposure) paidWhileLocked++;
            if (!ready) readyMismatch++;
        } catch {
            if (ready) readyMismatch++;
        }
    }

    function open(uint256 a, uint256 c, bool long, uint256 col, uint256 lev) external {
        address x = actors[a % actors.length];
        col = bound(col, 10e6, 50_000e6);
        lev = bound(lev, 1, 200);
        _mint(x, col);
        bool wasLocked = oracle.locked(clubs[c % 3]);
        vm.prank(x);
        try engine.open(clubs[c % 3], long, col, lev) returns (uint256 id) {
            posIds.push(id);
            opened++;
            if (wasLocked) opensWhileLocked++;
        } catch {}
    }

    function close(uint256 i) external {
        if (posIds.length == 0) return;
        uint256 id = posIds[i % posIds.length];
        (address owner, bytes32 club,,,,,) = engine.positions(id);
        if (owner == address(0) || engine.closeQueued(id)) return;
        bool wasLocked = oracle.locked(club);
        vm.prank(owner);
        try engine.close(id) {
            if (wasLocked) closesQueued++;
            else closed++;
        } catch {
            failedCloses++;
        }
    }

    /// @dev keepers settle queued closes once the club's lock is over (N-091)
    function settle(uint256 i) external {
        uint256[] memory q = engine.pendingCloses();
        if (q.length == 0) return;
        uint256 id = q[i % q.length];
        (, bytes32 club,,,,,) = engine.positions(id);
        if (oracle.locked(club)) return;
        try engine.settle(id) {
            settled++;
        } catch {
            failedSettles++;
        }
    }

    /// @dev a match lock from now (kickoff) for up to 6 days; refused inside the 1-hour gap
    function lock(uint256 c, uint256 dur) external {
        bytes32 club = clubs[c % 3];
        dur = bound(dur, 1 minutes, 6 days);
        (,, uint64 n,) = oracle.lockOf(club);
        uint64 st = uint64(block.timestamp);
        uint64 en = uint64(block.timestamp + dur);
        bytes32 d = oracle.lockDigest(club, st, en, n + 1);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(keyA, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(keyB, d);
        try oracle.setLock(club, st, en, n + 1, abi.encodePacked(r1, s1, v1), abi.encodePacked(r2, s2, v2)) {} catch {}
    }

    /// M-4's order in one step, so the fuzzer reaches it (N-136): a request queued during one club's
    /// lock, that lock ends, another club with pool exposure kicks off, then every open request is tried
    function ticketAcrossMatches(uint256 a, uint256 c, uint256 col, uint256 gap) external {
        uint256 c2 = c + 1;
        this.open(a, c, true, col, 100);
        this.open(a + 1, c2, true, col, 200);
        this.lock(c, 3 hours);
        this.requestWithdraw(a + 2, 100);
        try this.release(c) {} catch {}
        vm.warp(block.timestamp + bound(gap, 1 hours + 1, 3 days));
        this.lock(c2, 6 hours);
        vm.warp(block.timestamp + 85 minutes);
        for (uint256 r; r < pool.requestCount(); ++r) this.processWithdraw(r);
    }

    function release(uint256 c) external {
        bytes32 club = clubs[c % 3];
        (,, uint64 n,) = oracle.lockOf(club);
        bytes32 d = oracle.lockDigest(club, 0, 0, n + 1);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(keyA, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(keyB, d);
        oracle.setLock(club, 0, 0, n + 1, abi.encodePacked(r1, s1, v1), abi.encodePacked(r2, s2, v2));
    }

    function liquidate(uint256 i) external {
        if (posIds.length == 0) return;
        uint256 id = posIds[i % posIds.length];
        if (!engine.isLiquidatable(id)) return;
        try engine.liquidate(id) {
            liquidated++;
        } catch {
            failedLiquidations++;
        }
    }

    /// @dev oracle moves are bounded by the ±15% per-push clamp (B§5), at most one post per club
    ///      per 10 minutes (N-092): time moves forward as needed
    function post(uint256 c, uint256 moveBps, bool up) external {
        _keepers();
        bytes32 club = clubs[c % 3];
        (uint256 px, uint64 at,) = oracle.priceOf(club);
        if (block.timestamp < uint256(at) + 10 minutes) vm.warp(uint256(at) + 10 minutes);
        moveBps = bound(moveBps, 0, 1_500);
        uint256 next = up ? px * (10_000 + moveBps) / 10_000 : px * (10_000 - moveBps) / 10_000;
        if (next * 100 < px * 85) next = (px * 85 + 99) / 100;
        if (next == 0) next = 1;
        uint64 id = ++rid[club];
        bytes32 d = oracle.postDigest(club, next, id);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(keyA, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(keyB, d);
        oracle.post(club, next, id, abi.encodePacked(r1, s1, v1), abi.encodePacked(r2, s2, v2));
    }

    /// @dev a run of results in one direction, each push within ±15%
    function streak(uint256 c, uint256 steps, bool up) external {
        steps = bound(steps, 1, 8);
        for (uint256 i; i < steps; ++i) this.post(c, 1_500, up);
    }

    function setHold(uint256 c, bool h) external {
        bytes32 club = clubs[c % 3];
        uint64 n = oracle.holdNonce(club) + 1;
        bytes32 d = oracle.holdDigest(club, h, n);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(keyA, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(keyB, d);
        oracle.setHold(club, h, n, abi.encodePacked(r1, s1, v1), abi.encodePacked(r2, s2, v2));
    }

    function openWindow(uint256 c, uint256 dur) external {
        dur = bound(dur, 1, 15 minutes);
        vm.prank(keeper);
        pool.openWindow(clubs[c % 3], uint64(block.timestamp + dur));
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 days));
        _keepers();
    }

    /// @dev with promptKeepers, every liquidatable position is liquidated (the worker's keeper runs every minute)
    function _keepers() internal {
        if (!promptKeepers) return;
        for (uint256 i; i < posIds.length; ++i) {
            if (!engine.isLiquidatable(posIds[i])) continue;
            try engine.liquidate(posIds[i]) {
                liquidated++;
            } catch {
                failedLiquidations++;
            }
        }
    }
}

contract Tier2Invariants is StdInvariant, Base {
    Handler h;

    function h_opened() public view returns (uint256) { return h.opened(); }
    function h_liq() public view returns (uint256) { return h.liquidated(); }
    function h_q() public view returns (uint256) { return h.queued(); }

    function setUp() public override {
        super.setUp();
        h = new Handler(Handler.Config(usdc, oracle, engine, pool, KEY_A, KEY_B, keeper, [ARS, LIV, LAL], [rid[ARS], rid[LIV], rid[LAL]], false));
        targetContract(address(h));
    }

    /// Pool solvency (M3): trader collateral is fully backed and NAV never exceeds the cash held.
    function invariant_collateral_fully_backed() public view {
        assertEq(usdc.balanceOf(address(engine)), engine.totalCollateral());
    }

    function invariant_nav_le_cash() public view {
        assertLe(pool.nav(), usdc.balanceOf(address(pool)));
    }

    /// No USDC is created or lost inside the system.
    function invariant_conservation() public view {
        uint256 held = usdc.balanceOf(address(engine)) + usdc.balanceOf(address(pool)) + usdc.balanceOf(fees) + usdc.balanceOf(address(h));
        for (uint256 i; i < h.actorCount(); ++i) held += usdc.balanceOf(h.actors(i));
        assertEq(held, h.minted());
    }

    function invariant_shares_accounted() public view {
        uint256 s = pool.escrowedShares();
        for (uint256 i; i < h.actorCount(); ++i) s += pool.sharesOf(h.actors(i));
        assertEq(s, pool.totalShares());
    }

    /// Closes are never refused: outside a lock they settle at once, inside one they are queued.
    function invariant_closes_never_fail() public view {
        assertEq(h.failedCloses(), 0);
    }

    /// N-091: no position is opened on a locked club, and a queued close always settles once the
    /// lock is over.
    function invariant_no_opens_while_locked() public view {
        assertEq(h.opensWhileLocked(), 0);
    }

    function invariant_queued_closes_settle_after_the_lock() public {
        assertEq(h.failedSettles(), 0);
        uint256 snap = vm.snapshotState();
        vm.warp(block.timestamp + 6 days + 1); // every lock has ended by now
        uint256[] memory q = engine.pendingCloses();
        for (uint256 i; i < q.length; ++i) engine.settle(q[i]); // reverts → invariant failure
        assertEq(engine.pendingCloses().length, 0);
        vm.revertToState(snap);
    }

    /// N-133: no deposit is accepted while a club the pool holds exposure on is under its match lock.
    function invariant_no_deposits_while_locked_with_exposure() public view {
        assertEq(h.depositsWhileLocked(), 0);
    }

    /// N-135 (audit 08ed7af M-3): no withdrawal is paid at once while a club the pool holds exposure
    /// on is under its match lock; it is queued and settles after the lock.
    function invariant_no_immediate_redemption_while_locked_with_exposure() public view {
        assertEq(h.redeemedWhileLocked(), 0);
    }

    /// N-136 (M-4 of the 5f2d3e5 review): a queued request is never paid while a match lock holds on a
    /// club where the pool has exposure above the floor, however long ago it was made.
    function invariant_no_queued_payment_while_locked_with_exposure() public view {
        assertEq(h.paidWhileLocked(), 0);
        assertEq(h.readyMismatch(), 0);
    }

    /// N-133 (LP fairness): a deposit followed in the same block by realising every loss that can be
    /// realised (liquidations) and a full redemption never returns more than was deposited, so new
    /// money cannot take value that existing LPs carried (the audit's M-1).
    function invariant_no_same_block_deposit_gain() public {
        uint256 snap = vm.snapshotState();
        address jit = makeAddr("jit-invariant");
        uint256 amt = 1_000_000e6;
        usdc.mint(jit, amt);
        vm.startPrank(jit);
        usdc.approve(address(pool), amt);
        try pool.deposit(amt) returns (uint256 s) {
            vm.stopPrank();
            uint256 bounties;
            for (uint256 i; i < h.posCount(); ++i) {
                uint256 id = h.posIds(i);
                if (!engine.isLiquidatable(id)) continue;
                uint256 b0 = usdc.balanceOf(jit);
                vm.prank(jit);
                engine.liquidate(id);
                bounties += usdc.balanceOf(jit) - b0;
            }
            uint256 n = pool.requestCount();
            vm.prank(jit);
            pool.requestWithdraw(s);
            if (pool.requestCount() == n) {
                assertLe(usdc.balanceOf(jit), amt + bounties + 1, "same-block deposit gain");
            }
        } catch {
            vm.stopPrank();
        }
        vm.revertToState(snap);
    }

    /// Liquidations always callable (M3): every liquidatable position can be liquidated now,
    /// whatever the HOLD and window state.
    function invariant_liquidations_always_callable() public {
        assertEq(h.failedLiquidations(), 0);
        uint256 snap = vm.snapshotState();
        for (uint256 i; i < h.posCount(); ++i) {
            uint256 id = h.posIds(i);
            if (engine.isLiquidatable(id)) {
                engine.liquidate(id); // reverts → invariant failure
            }
        }
        vm.revertToState(snap);
    }

    /// Withdrawals never permanently blocked (M3): every queued request settles and every LP can
    /// take out all of its shares within 15 minutes, or once the clubs' match locks end, which is
    /// never more than 6 days away (a window stays open while its club is locked, N-111).
    function invariant_withdrawals_never_permanently_blocked() public {
        uint256 snap = vm.snapshotState();
        uint256 t = block.timestamp + 15 minutes;
        bytes32[3] memory ids = [ARS, LIV, LAL];
        for (uint256 i; i < 3; ++i) {
            (uint64 st, uint64 en,,) = oracle.lockOf(ids[i]);
            if (st != 0 && en > t) t = en;
        }
        assertLe(t, block.timestamp + 6 days + 15 minutes);
        vm.warp(t);
        for (uint256 r; r < pool.requestCount(); ++r) {
            (,,, bool done,) = pool.requests(r);
            if (!done) pool.processWithdraw(r);
        }
        for (uint256 i; i < h.actorCount(); ++i) {
            address x = h.actors(i);
            uint256 s = pool.sharesOf(x);
            if (s == 0) continue;
            vm.prank(x);
            pool.requestWithdraw(s); // immediate: every window has ended
            assertEq(pool.sharesOf(x), 0);
        }
        vm.revertToState(snap);
    }
}

/// N-135 (review of 08ed7af, L-29): with the maintenance margin at the oracle's 15% move per post and keepers
/// that liquidate between posts, no position is ever past zero equity, so what the marked value counts as owed
/// by traders is always collectable, and a deposit never pays for bad debt.
contract Tier2PromptKeeperInvariants is StdInvariant, Base {
    Handler h;

    function setUp() public override {
        super.setUp();
        h = new Handler(Handler.Config(usdc, oracle, engine, pool, KEY_A, KEY_B, keeper, [ARS, LIV, LAL], [rid[ARS], rid[LIV], rid[LAL]], true));
        targetContract(address(h));
    }

    function invariant_no_bad_debt() public view {
        for (uint256 i; i < h.posCount(); ++i) {
            uint256 id = h.posIds(i);
            (address owner,,,,,,) = engine.positions(id);
            if (owner == address(0)) continue;
            assertGe(engine.equityOf(id), -2, "a position past zero equity");
        }
    }

    /// a deposit, then every loss realised (liquidations) and every open position closed at the same price,
    /// then a full redemption: the depositor gets back what it paid, less at most 1 USDC of rounding and the
    /// funding counted at deposit
    function invariant_depositor_never_pays_for_bad_debt() public {
        uint256 snap = vm.snapshotState();
        address dep = makeAddr("depositor-invariant");
        uint256 amt = 1_000_000e6;
        usdc.mint(dep, amt);
        vm.startPrank(dep);
        usdc.approve(address(pool), amt);
        try pool.deposit(amt) returns (uint256 s) {
            vm.stopPrank();
            bool all = true;
            for (uint256 i; i < h.posCount(); ++i) {
                uint256 id = h.posIds(i);
                (address owner, bytes32 club,,,,,) = engine.positions(id);
                if (owner == address(0)) continue;
                if (engine.isLiquidatable(id)) {
                    engine.liquidate(id);
                } else if (!oracle.locked(club) && !engine.closeQueued(id)) {
                    vm.prank(owner);
                    engine.close(id);
                } else {
                    all = false; // a close during a lock only queues: not every loss is realised now
                }
            }
            uint256 n = pool.requestCount();
            vm.prank(dep);
            pool.requestWithdraw(s);
            if (all && pool.requestCount() == n) assertGe(usdc.balanceOf(dep) + 1e6, amt, "the depositor paid for value that was not there");
        } catch {
            vm.stopPrank();
        }
        vm.revertToState(snap);
    }
}
