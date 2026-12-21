// Review L-17 (2026-12-21): a result that arrives 6 to 7 days after kickoff (the catch-up reads 7 days
// back) must still get its club locked until the price has converged. The lock loader now reaches past
// the catch-up window.
import { test, expect } from "bun:test";
import { planLocks, LOCK } from "../src/services/match-locks.ts";
import { CATCHUP } from "../src/services/catchup.ts";

const now = 1_800_000_000;
const fx = { id: "fb:EPL:x:a:b", sport: "fb", comp: "EPL", home: "fb:a", away: "fb:b", startS: now - 6.5 * 86_400, applied: true, appliedS: now - 60, status: "final" };
const locks = new Map([["fb:a", { start: now - 6.5 * 86_400, end: now - 0.5 * 86_400, nonce: 3n, lastEnd: 0 }]]);

test("the lock loader reaches past the results catch-up", () => {
  expect(LOCK.lookbackS).toBeGreaterThanOrEqual(CATCHUP.maxDays * 86_400 + 86_400);
});

test("a result applied 6.5 days after kickoff is loaded and its unconverged club is locked again", () => {
  const loaded = [fx].filter((f) => f.startS >= now - LOCK.lookbackS); // the gte(startTs, now - LOCK.lookbackS) of loadLockFixtures
  expect(loaded).toHaveLength(1);
  const out = planLocks({ nowS: now, clubs: ["fb:a"], fixtures: loaded, locks, converged: () => false });
  expect(out).toHaveLength(1);
  expect(out[0]!.start).toBeGreaterThan(0);
});

test("a result still unapplied 6.5 days after kickoff relocks the club after its expired lock", () => {
  const pending = { ...fx, applied: false, appliedS: undefined };
  const out = planLocks({ nowS: now, clubs: ["fb:a"], fixtures: [pending], locks, converged: () => true });
  expect(out).toHaveLength(1);
  expect(out[0]!.why).toContain("finished, result not applied yet");
});
