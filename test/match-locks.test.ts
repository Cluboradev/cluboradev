import { describe, expect, test } from "bun:test";
import { planLocks, lockDuration, LOCK, type LockFixture, type LockState } from "../src/services/match-locks.ts";

const H = 3600;
const now = 1_800_000_000;
const fx = (o: Partial<LockFixture> = {}): LockFixture => ({ id: "fb:epl:2026:x", sport: "fb", comp: "epl", home: "fb:a", away: "fb:b", startS: now + 2 * H, applied: false, ...o });
const none = new Map<string, LockState>();
const run = (fixtures: LockFixture[], locks = none, converged: (c: string) => boolean | undefined = () => true, t = now) => planLocks({ nowS: t, clubs: ["fb:a", "fb:b", "fb:c"], fixtures, locks, converged });

describe("match lock planning (N-091)", () => {
  test("durations per sport and cricket format; never above 6 days", () => {
    expect(lockDuration("fb", "epl")).toBe(4 * H);
    expect(lockDuration("cri", "intl-odi")).toBe(10 * H);
    expect(lockDuration("cri", "ipl")).toBe(5 * H);
    expect(lockDuration("cri", "intl-test")).toBeLessThanOrEqual(LOCK.maxS);
  });
  test("a fixture within 6 days locks both clubs from kickoff; a club without one is left alone", () => {
    const p = run([fx()]);
    expect(p.map((a) => [a.clubId, a.start, a.end])).toEqual([
      ["fb:a", now + 2 * H, now + 2 * H + LOCK.maxS],
      ["fb:b", now + 2 * H, now + 2 * H + LOCK.maxS],
    ]);
    expect(run([fx({ startS: now + 6 * 24 * H + H })])).toEqual([]);
    // N-112: set days ahead, so an outage that begins before the match still finds the club locked
    expect(run([fx({ startS: now + 5 * 24 * H })])[0]).toMatchObject({ start: now + 5 * 24 * H, end: now + 5 * 24 * H + LOCK.maxS });
  });
  test("N-112: a tennis match reported live before its listed time (order of play) is locked at once; one still scheduled waits for its time", () => {
    const ten = (o: Partial<LockFixture>) => fx({ id: "ten:atp-hard:x", sport: "ten", comp: "atp-hard", home: "fb:a", away: "fb:b", startS: now + 3 * H, ...o });
    const p = run([ten({ status: "live" })]);
    expect(p.map((a) => [a.clubId, a.start, a.end])).toEqual([
      ["fb:a", now, now + LOCK.maxS],
      ["fb:b", now, now + LOCK.maxS],
    ]);
    expect(p[0]!.why).toContain("seen live before its listed time");
    // a final reported early with the result not applied yet is locked too
    expect(run([ten({ status: "final" })])[0]).toMatchObject({ start: now });
    // still scheduled: a pending lock from the listed time, as for any kickoff
    expect(run([ten({ status: "scheduled" })])[0]).toMatchObject({ start: now + 3 * H });
    // an active lock is not released while the early match waits for its result
    const locks = new Map([["fb:a", { start: now - 60, end: now - 60 + LOCK.maxS, nonce: 1n, lastEnd: 0 }]]);
    expect(run([ten({ status: "live" })], locks).filter((a) => a.clubId === "fb:a")).toEqual([]);
  });
  test("a fixture under way with no lock (worker was down) is locked from now", () => {
    const p = run([fx({ startS: now - H })]);
    expect(p[0]).toMatchObject({ clubId: "fb:a", start: now, end: now + LOCK.maxS });
  });
  test("pending lock: kickoff moved → moved; fixture gone → released; unchanged → nothing", () => {
    const locks = new Map([["fb:a", { start: now + 2 * H, end: now + 2 * H + LOCK.maxS, nonce: 1n, lastEnd: 0 }]]);
    expect(run([fx({ startS: now + 3 * H, away: "fb:c" })], locks).find((a) => a.clubId === "fb:a")).toMatchObject({ start: now + 3 * H, end: now + 3 * H + LOCK.maxS });
    expect(run([], locks)).toEqual([{ clubId: "fb:a", start: 0, end: 0, why: "no fixture of the club near the lock's start any more (cancelled, or moved more than 6 days away)" }]);
    expect(run([fx({ away: "fb:c" })], locks).filter((a) => a.clubId === "fb:a")).toEqual([]);
  });
  test("active lock: released only when the result is applied AND the price converged", () => {
    const locks = new Map([["fb:a", { start: now - H, end: now + 3 * H, nonce: 1n, lastEnd: 0 }]]);
    const live = fx({ startS: now - H, away: "fb:c" });
    expect(run([live], locks).filter((a) => a.clubId === "fb:a")).toEqual([]);
    expect(run([{ ...live, applied: true }], locks, () => false).filter((a) => a.clubId === "fb:a")).toEqual([]);
    expect(run([{ ...live, applied: true }], locks, () => true).find((a) => a.clubId === "fb:a")).toMatchObject({ start: 0, end: 0 });
  });
  test("active lock near its end with the result pending is extended by 2 h, capped at start + 6 days", () => {
    const locks = new Map([["fb:a", { start: now - 3.8 * H, end: now + 0.2 * H, nonce: 1n, lastEnd: 0 }]]);
    const a = run([fx({ startS: now - 3.8 * H, away: "fb:c" })], locks).find((x) => x.clubId === "fb:a")!;
    expect(a).toMatchObject({ start: now - 3.8 * H, end: now + 2.2 * H });
    const old = new Map([["fb:a", { start: now - LOCK.maxS + 600, end: now + 300, nonce: 1n, lastEnd: 0 }]]);
    expect(run([fx({ startS: now - LOCK.maxS + 600, away: "fb:c" })], old).find((x) => x.clubId === "fb:a")!.end).toBe(now - LOCK.maxS + 600 + LOCK.maxS);
  });
  test("a new lock starts at least 1 h after the last one ended (ClubOracle's gap)", () => {
    const locks = new Map([["fb:a", { start: 0, end: 0, nonce: 2n, lastEnd: now - 600 }]]);
    const a = run([fx({ startS: now + 600, away: "fb:c" })], locks).find((x) => x.clubId === "fb:a")!;
    expect(a.start).toBe(now - 600 + LOCK.gapS + LOCK.gapMarginS);
  });
  test("an applied, converged result does not lock again; an abandoned match holds no lock", () => {
    expect(run([fx({ startS: now - H, applied: true, appliedS: now - 600 })])).toEqual([]);
    expect(run([fx({ startS: now - H, status: "abandoned" })])).toEqual([]);
  });
});

describe("a worker that starts mid-match or after full time (N-107)", () => {
  const club = (p: ReturnType<typeof run>, c = "fb:a") => p.filter((a) => a.clubId === c);
  test("mid-match: locked at once, before convergence is known, and held while the result is pending", () => {
    const nba = fx({ id: "nba:reg:x", sport: "nba", comp: "reg", startS: now - 2 * H });
    const p = run([nba], none, () => undefined);
    expect(club(p)).toEqual([{ clubId: "fb:a", start: now, end: now + LOCK.maxS, why: "under way: locked now (nba:reg:x)" }]);
    // the next minute: the lock is active, began after kickoff; it is NOT released (the old gap)
    const locks = new Map([["fb:a", { start: now, end: now + 2 * H, nonce: 1n, lastEnd: 0 }]]);
    expect(club(run([nba], locks, () => true, now + 60))).toEqual([]);
    // near its end with the result still pending: extended
    expect(club(run([nba], locks, () => true, now + 2 * H - 600))[0]).toMatchObject({ start: now, end: now + 4 * H });
    // applied, price not yet converged: held; converged: released
    const done = { ...nba, applied: true, appliedS: now + 3 * H };
    expect(club(run([done], locks, () => false, now + H))).toEqual([]);
    expect(club(run([done], locks, () => undefined, now + H))).toEqual([]);
    expect(club(run([done], locks, () => true, now + H))[0]).toMatchObject({ start: 0, end: 0, why: "result applied and price converged" });
  });
  test("a five-day cricket Test under way on day 3 is locked to its end", () => {
    const t = fx({ id: "cri:intl-test:x", sport: "cri", comp: "intl-test", startS: now - 50 * H });
    expect(club(run([t], none, () => undefined))[0]).toMatchObject({ start: now, end: now + LOCK.maxS });
  });
  test("after full time, result not applied yet (past the sport's duration): locked at once", () => {
    const late = fx({ startS: now - 9 * H });
    expect(club(run([late], none, () => undefined))[0]).toMatchObject({ start: now, end: now + LOCK.maxS, why: `finished, result not applied yet: locked now (${late.id})` });
  });
  test("after full time, result applied but price not converged: locked at once; unknown convergence does not lock", () => {
    const f = fx({ startS: now - 5 * H, applied: true, appliedS: now - 1800 });
    expect(club(run([f], none, () => false))[0]).toMatchObject({ start: now, why: `result applied, price still converging: locked now (${f.id})` });
    expect(club(run([f], none, () => undefined))).toEqual([]);
    // applied more than 12 h ago: a later price change (regression) does not lock the club
    expect(club(run([{ ...f, appliedS: now - 13 * H }], none, () => false))).toEqual([]);
  });
  test("a pending lock is never released while a started match waits for its result", () => {
    // the 1-hour gap pushed the lock past kickoff; the match is under way, then finished unapplied
    const pendStart = now - 1800 + LOCK.gapS + LOCK.gapMarginS;
    const locks = new Map([["fb:a", { start: pendStart, end: pendStart + LOCK.maxS, nonce: 2n, lastEnd: now - 1800 }]]);
    for (const startS of [now - H, now - 6 * H]) expect(club(run([fx({ startS })], locks, () => true))).toEqual([]);
    // once applied and converged before the lock began, it is released, and says why
    expect(club(run([fx({ startS: now - 3 * H, applied: true, appliedS: now - 60 })], locks, () => true))[0]!.why).toMatch(/^result already applied and price converged before the lock began/);
  });
  test("M-1 (audit 2026-12-11): locks fail closed at the 6-day cap and are released by the worker, not by time", () => {
    // every new lock (upcoming, under way, finished unapplied) ends at start + 6 days
    for (const [f, start] of [[fx(), now + 2 * H], [fx({ startS: now - H }), now], [fx({ startS: now - 9 * H }), now]] as const)
      expect(club(run([f], none, () => undefined))[0]).toMatchObject({ start, end: start + LOCK.maxS });
    // a short pending lock (set by an older worker) is raised to the cap
    const short = new Map([["fb:a", { start: now + 2 * H, end: now + 6 * H, nonce: 1n, lastEnd: 0 }]]);
    expect(club(run([fx()], short))[0]).toMatchObject({ start: now + 2 * H, end: now + 2 * H + LOCK.maxS });
    // hours after the expected end, with no worker action the lock still holds (nothing to extend)
    const held = new Map([["fb:a", { start: now - 9 * H, end: now - 9 * H + LOCK.maxS, nonce: 1n, lastEnd: 0 }]]);
    expect(club(run([fx({ startS: now - 9 * H })], held, () => undefined))).toEqual([]);
    // released once the result is applied and the price has converged
    expect(club(run([fx({ startS: now - 9 * H, applied: true, appliedS: now - 600 })], held, () => true))[0]).toMatchObject({ start: 0, end: 0, why: "result applied and price converged" });
  });
  test("the deployment's own lock gap (N-109): 60 s on a test chain", () => {
    const locks = new Map([["fb:a", { start: 0, end: 0, nonce: 2n, lastEnd: now - 30 }]]);
    const p = planLocks({ nowS: now, clubs: ["fb:a"], fixtures: [fx({ startS: now - H })], locks, converged: () => true, gapS: 60 });
    expect(p[0]!.start).toBe(now - 30 + 60 + LOCK.gapMarginS);
    expect(p[0]!.why).toMatch(/60-second gap/);
  });
  test("an expired lock counts for ClubOracle's 1-hour gap", () => {
    const locks = new Map([["fb:a", { start: now - 6 * H, end: now - 600, nonce: 3n, lastEnd: 0 }]]);
    expect(club(run([fx({ startS: now - 7 * H })], locks, () => true))[0]!.start).toBe(now - 600 + LOCK.gapS + LOCK.gapMarginS);
  });
  test("an active lock is held through a next match that starts within the gap", () => {
    const locks = new Map([["fb:a", { start: now - 4 * H, end: now + 600, nonce: 1n, lastEnd: 0 }]]);
    const p = club(run([fx({ startS: now - 4 * H, applied: true, appliedS: now - H }), fx({ id: "fb:epl:2026:y", startS: now + 1800 })], locks, () => true));
    expect(p[0]).toMatchObject({ start: now - 4 * H, end: now + 1800 + 4 * H });
  });
});

describe("runLockPass: a long first pass (N-114, found on the 48313f4 deploy)", () => {
  test("160 kickoffs and a cricket Test under way: the Test's clubs are locked first, from when each is signed, and signer B signs every lock", async () => {
    const { runLockPass } = await import("../src/services/match-locks.ts");
    const { SignerPolicy } = await import("../src/signer/policy.ts");
    const { onchainClubId } = await import("../src/markets/catalog.ts");
    const t0 = 1_800_000_000;
    let clock = t0;
    const kick = Array.from({ length: 80 }, (_, i): LockFixture => ({ id: `fb:epl:${i}`, sport: "fb", comp: "epl", home: `fb:h${i}`, away: `fb:a${i}`, startS: t0 + 3600 + i * 600, applied: false }));
    const test = { id: "cri:intl-test:aus-nz", sport: "cri", comp: "intl-test", home: "cri:australia", away: "cri:new-zealand", startS: t0 - 30 * 3600, applied: false, status: "live" } as LockFixture;
    const clubs = [...kick.flatMap((f) => [f.home, f.away]), test.home, test.away];
    const policy = new SignerPolicy({ chainId: 46630, oracle: "0x00000000000000000000000000000000000000aa" }, {
      price: async () => ({ px: 0n, updatedAt: 0n, resultId: 0n, holdNonce: 0n }),
      lock: async () => ({ start: 0n, end: 0n, nonce: 0n }),
    });
    const sent: { club: string; start: number; at: number; refused: string | null }[] = [];
    const client = {
      lockStates: async () => new Map<string, LockState>(),
      setLock: async (club: string, start: number, end: number) => {
        const refused = await policy.check(46630, "0x00000000000000000000000000000000000000aa", { kind: "lock", clubId: onchainClubId(club), start: String(start), end: String(end), nonce: String(sent.length + 1) }, clock * 1000);
        sent.push({ club, start, at: clock, refused });
        clock += 4; // one send, about 4 s each
        if (refused) throw new Error(refused);
      },
    };
    const r = await runLockPass({ client, clubs, fixtures: [...kick, test], nowS: t0, converged: () => undefined, gapS: 60, log: () => {}, error: () => {}, clockS: () => clock });
    expect(sent).toHaveLength(162);
    expect(r.failed).toEqual([]);
    expect(sent.every((s) => s.refused === null)).toBe(true);
    expect(sent.slice(0, 2).map((s) => s.club).sort()).toEqual(["cri:australia", "cri:new-zealand"]);
    for (const s of sent.slice(0, 2)) expect(s.start).toBe(s.at); // starts when signed
    expect(clock - t0).toBeGreaterThan(600); // the pass itself took over 10 minutes
  });

  test("a kickoff that falls during a long pass is sent in start order and starts when signed (independent check of 90be7ba)", async () => {
    const { runLockPass } = await import("../src/services/match-locks.ts");
    const { SignerPolicy } = await import("../src/signer/policy.ts");
    const { onchainClubId } = await import("../src/markets/catalog.ts");
    const t0 = 1_800_000_000;
    let clock = t0;
    // listed in an order that puts the near kickoff last; kickoffs at t0+60 and t0+300 fall inside the pass
    const kick = Array.from({ length: 80 }, (_, i): LockFixture => ({ id: `fb:epl:${i}`, sport: "fb", comp: "epl", home: `fb:h${i}`, away: `fb:a${i}`, startS: i === 79 ? t0 + 60 : i === 78 ? t0 + 300 : t0 + 3600 + i * 600, applied: false }));
    const clubs = kick.flatMap((f) => [f.home, f.away]);
    const policy = new SignerPolicy({ chainId: 46630, oracle: "0x00000000000000000000000000000000000000aa" }, {
      price: async () => ({ px: 0n, updatedAt: 0n, resultId: 0n, holdNonce: 0n }),
      lock: async () => ({ start: 0n, end: 0n, nonce: 0n }),
    });
    const sent: { club: string; start: number; at: number; refused: string | null }[] = [];
    const client = {
      lockStates: async () => new Map<string, LockState>(),
      setLock: async (club: string, start: number, end: number) => {
        const refused = await policy.check(46630, "0x00000000000000000000000000000000000000aa", { kind: "lock", clubId: onchainClubId(club), start: String(start), end: String(end), nonce: String(sent.length + 1) }, clock * 1000);
        sent.push({ club, start, at: clock, refused });
        clock += 4;
        if (refused) throw new Error(refused);
      },
    };
    const r = await runLockPass({ client, clubs, fixtures: kick, nowS: t0, converged: () => undefined, gapS: 60, log: () => {}, error: () => {}, clockS: () => clock });
    expect(r.failed).toEqual([]);
    expect(sent.every((s) => s.refused === null)).toBe(true);
    expect(sent.slice(0, 2).map((s) => s.club).sort()).toEqual(["fb:a79", "fb:h79"]); // the t0+60 kickoff first
    for (const s of sent.filter((x) => x.club.endsWith("79") || x.club.endsWith("78"))) expect(s.start).toBe(Math.max(s.at, s.club.endsWith("79") ? t0 + 60 : t0 + 300));
  });
});

