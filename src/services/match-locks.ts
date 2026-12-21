import { and, gte, lte, inArray, isNotNull, or } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { fixtures, results } from "../db/schema.ts";
import { parseFixtureId } from "../domain/fixture-id.ts";

/**
 * Match locks (owner-approved change, SPEC_NOTES N-091). For a market club with a match, ClubOracle
 * is locked from scheduled kickoff until the result is applied and the club's posted price has
 * converged to its true Form Price (every clamp step posted). While locked, PerpEngine accepts no
 * new positions on the club and queues its closes, which settle after the lock at the post-result
 * price. The worker plans locks from the fixtures calendar:
 * - a lock is set up to 6 days before kickoff (N-112: so a worker outage that begins days before the
 *   match still finds it locked), starting at kickoff and ending at ClubOracle's cap,
 *   start + 6 days (fail closed, N-111: if the worker or signer B is down, the lock holds instead of
 *   lapsing with the result known); a rescheduled kickoff moves it; a lock that has not begun is
 *   released when nothing needs it any more (cancelled, abandoned, moved away);
 * - a club whose match has started and has no applied result (under way, or finished and not yet
 *   applied), or whose result was applied in the last 12 hours and whose price has not converged,
 *   is locked at once, also when the worker starts mid-match or after full time (N-107);
 * - a lock is released only when no started match of the club waits for its result and the price
 *   has converged (known: never before the publisher's first pass);
 * - the worker releases the lock as soon as the result is applied and the price has converged, so
 *   the 6-day end is only reached in an outage. A lock set short (an older deployment's) and about to
 *   run out while the result is still pending is extended by 2 hours at a time, never past start + 6
 *   days (ClubOracle's limit).
 * ClubOracle keeps at least 1 hour between locks; a new lock starts no earlier, so a lock is
 * also held through a next match that starts within that hour.
 */
export const LOCK = {
  /** how far ahead a lock is set before kickoff (it holds no trade until it begins) */
  lookaheadS: 6 * 86_400,
  maxS: 6 * 86_400,
  /** how far back fixtures are loaded: past the results catch-up's reach (CATCHUP.maxDays, 7 days),
   *  so a result applied late still gets its club locked until the price has converged (review L-17) */
  lookbackS: 8 * 86_400,
  gapS: 3600,
  extendS: 2 * 3600,
  extendWhenLeftS: 30 * 60,
  gapMarginS: 60,
  /** an applied result keeps (or puts) its club locked until converged for this long at most */
  convergeS: 12 * 3600,
} as const;

/** longest normal time from kickoff to an applied result, per sport (and cricket format) */
export function lockDuration(sport: string, comp: string): number {
  const h = 3600;
  switch (sport) {
    case "fb":
      return 4 * h; // 90 min, stoppage, extra time, penalties, quorum and the 10-minute window
    case "nba":
      return 4 * h;
    case "nfl":
      return 5 * h;
    case "ten":
      return 7 * h; // best of five sets
    case "cri":
      if (comp.includes("test")) return 5 * 86_400 + 6 * h; // five days
      if (comp.includes("odi")) return 10 * h;
      return 5 * h; // T20 and IPL
    default:
      return 4 * h;
  }
}

export interface LockFixture {
  id: string;
  sport: string;
  comp: string;
  home: string;
  away: string;
  startS: number;
  applied: boolean;
  /** when the result was applied (unix s), if it was */
  appliedS?: number;
  /** calendar / match state: "abandoned" (postponed, no result to apply) holds no lock */
  status?: string;
}

export interface LockState {
  start: number;
  end: number;
  nonce: bigint;
  lastEnd: number;
}

export type LockAction = { clubId: string; start: number; end: number; why: string };

const iso = (s: number) => new Date(s * 1000).toISOString();

/**
 * One plan per minute, from the fixtures of the last 6 days and the next 6 days (N-091, N-107, N-112).
 * A club must be locked while any of its matches has started (not abandoned) and its result is not
 * applied, and after that until its posted price has converged. That holds the same way whether
 * the lock was set at kickoff or the worker started mid-match or after full time: such a club is
 * locked at once (or, when ClubOracle's 1-hour gap after an earlier lock forbids that, from the
 * first moment it allows). A lock is never released while a started match of the club has no
 * applied result, nor while convergence is unknown (before the publisher's first pass).
 */
export function planLocks(o: {
  nowS: number;
  clubs: string[];
  fixtures: LockFixture[];
  locks: Map<string, LockState>;
  /** true / false once known; undefined before the publisher's first pass */
  converged: (clubId: string) => boolean | undefined;
  /** ClubOracle.MIN_UNLOCKED_GAP of this deployment (N-109); default the mainnet hour */
  gapS?: number;
}): LockAction[] {
  const { nowS: now } = o;
  const gap = o.gapS ?? LOCK.gapS;
  const byClub = new Map<string, LockFixture[]>();
  for (const f of o.fixtures) for (const c of [f.home, f.away]) (byClub.get(c) ?? byClub.set(c, []).get(c)!).push(f);
  const out: LockAction[] = [];
  for (const club of o.clubs) {
    const fx = (byClub.get(club) ?? []).sort((a, b) => a.startS - b.startS);
    const l = o.locks.get(club) ?? { start: 0, end: 0, nonce: 0n, lastEnd: 0 };
    const active = l.start !== 0 && now >= l.start && now < l.end;
    const pending = l.start !== 0 && now < l.start;
    const live = (f: LockFixture) => f.status !== "abandoned";
    // started: its listed time has passed, or it is reported under way or over before that time
    // (tennis order of play, N-112)
    const begun = (f: LockFixture) => f.startS <= now || f.status === "live" || f.status === "final" || f.status === "awarded";
    // started and not applied: under way, or finished with the result still to apply
    const unapplied = fx.filter((f) => live(f) && begun(f) && !f.applied);
    const conv = o.converged(club);
    const recent = fx.filter((f) => live(f) && begun(f) && f.applied && (f.appliedS ?? f.startS) >= now - LOCK.convergeS).at(-1);
    const upcoming = fx.find((f) => live(f) && !begun(f) && !f.applied && f.startS <= now + LOCK.lookaheadS);
    if (active) {
      // the next match starts before a new lock could (ClubOracle's 1-hour gap): keep this one
      const soon = upcoming && upcoming.startS <= now + gap + LOCK.gapMarginS ? upcoming : undefined;
      if (!unapplied.length && conv === true && !soon) {
        out.push({ clubId: club, start: 0, end: 0, why: "result applied and price converged" });
        continue;
      }
      const cap = l.start + LOCK.maxS;
      const want = soon ? Math.min(cap, Math.max(l.end, soon.startS + lockDuration(soon.sport, soon.comp))) : l.end;
      if (want > l.end) out.push({ clubId: club, start: l.start, end: want, why: `next match soon: held through it (${soon!.id})` });
      else if (l.end - now < LOCK.extendWhenLeftS && l.end < cap) {
        const why = unapplied.length ? `result still pending: extended (${unapplied[0]!.id})` : conv === undefined ? "convergence not known yet: extended" : "price still converging: extended";
        out.push({ clubId: club, start: l.start, end: Math.min(cap, l.end + LOCK.extendS), why });
      }
      continue;
    }
    // no active lock (none, pending or expired); an expired lock counts as the last one for the gap
    const lastEnd = l.start !== 0 && now >= l.end ? Math.max(l.lastEnd, l.end) : l.lastEnd;
    const earliest = lastEnd ? Math.max(now, lastEnd + gap + LOCK.gapMarginS) : now;
    const need = unapplied[0] ?? (conv === false ? recent : undefined);
    if (need) {
      const start = earliest;
      const end = start + LOCK.maxS; // fail closed (N-111): released by the worker, not by time
      if (pending && l.start === start && l.end >= end) continue;
      const what = need.applied ? "result applied, price still converging" : need.startS > now ? "seen live before its listed time" : need.startS + lockDuration(need.sport, need.comp) > now ? "under way" : "finished, result not applied yet";
      out.push({ clubId: club, start, end, why: `${what}: locked ${start > now ? `from ${iso(start)} (ClubOracle's ${gap}-second gap after the last lock)` : "now"} (${need.id})` });
      continue;
    }
    if (upcoming) {
      const start = Math.max(upcoming.startS, earliest);
      const end = start + LOCK.maxS; // fail closed (N-111): released by the worker, not by time
      if (pending && l.start === start && l.end >= end) continue;
      out.push({ clubId: club, start, end, why: pending ? `kickoff moved (${upcoming.id})` : `kickoff ${iso(upcoming.startS)} (${upcoming.id})` });
      continue;
    }
    if (pending) out.push({ clubId: club, start: 0, end: 0, why: releaseReason(fx, l, now) });
  }
  return out;
}

/** why a lock that has not begun is no longer needed (nothing started is waiting for a result) */
function releaseReason(fx: LockFixture[], l: LockState, now: number): string {
  const near = fx.filter((f) => Math.abs(f.startS - l.start) <= 6 * 3600).sort((a, b) => Math.abs(a.startS - l.start) - Math.abs(b.startS - l.start))[0];
  if (!near) return "no fixture of the club near the lock's start any more (cancelled, or moved more than 6 days away)";
  if (near.status === "abandoned") return `match abandoned or postponed (${near.id})`;
  if (near.applied) return `result already applied and price converged before the lock began (${near.id})`;
  if (near.startS > now + LOCK.lookaheadS) return `kickoff moved more than 6 days away (${near.id})`;
  return `not needed (${near.id})`;
}

/**
 * One lock pass (the worker runs it before its first price pass, then every minute): reads the
 * lock state of every club, plans, and sets / moves / extends / releases with both signatures.
 * Each lock goes through the pusher wallet's one sender (N-106).
 */
export async function runLockPass(d: {
  client: { lockStates(clubs: string[]): Promise<Map<string, LockState>>; setLock(clubId: string, start: number, end: number, lastNonce?: bigint): Promise<unknown> };
  clubs: string[];
  fixtures: LockFixture[];
  nowS: number;
  converged: (clubId: string) => boolean | undefined;
  gapS?: number;
  dryRun?: boolean;
  log?: (m: string) => void;
  error?: (m: string) => void;
  /** seconds now, read as each lock is sent (default the system clock) */
  clockS?: () => number;
}): Promise<{ done: LockAction[]; failed: LockAction[] }> {
  const log = d.log ?? ((m: string) => console.log(m));
  const error = d.error ?? ((m: string) => console.error(m));
  const locks = await d.client.lockStates(d.clubs);
  const planned = planLocks({ nowS: d.nowS, clubs: d.clubs, fixtures: d.fixtures, locks, converged: d.converged, gapS: d.gapS });
  // a new lock that starts at once (a match under way, or finished with its result pending) goes
  // out first, and starts when it is signed: a pass sends one lock after another, so a start fixed
  // when the pass began would be minutes in the past by the end of a long first pass, and signer B
  // refuses a start more than 2 minutes back (N-114, found on the 48313f4 deploy)
  // order: new locks due now, then changes to locks in effect, then the other new locks by start
  // (a kickoff during the pass goes out before later ones); any new lock whose start has passed by
  // the time it is signed takes the signing time as its start (independent check of 90be7ba)
  const isNew = (a: LockAction) => a.start !== 0 && a.start !== (locks.get(a.clubId)?.start ?? 0);
  const now0 = (a: LockAction) => isNew(a) && a.start <= d.nowS;
  const later = planned.filter((a) => isNew(a) && !now0(a)).sort((x, y) => x.start - y.start);
  const plan = [...planned.filter(now0), ...planned.filter((a) => !isNew(a)), ...later];
  const clock = d.clockS ?? (() => Math.floor(Date.now() / 1000));
  const done: LockAction[] = [];
  const failed: LockAction[] = [];
  for (const planAction of plan) {
    let a = planAction;
    const at = clock();
    if (isNew(a) && a.start <= at) a = { ...a, start: at, end: at + (a.end - a.start) };
    const what = a.start === 0 ? "release" : `lock ${iso(a.start)} → ${iso(a.end)}`;
    try {
      await d.client.setLock(a.clubId, a.start, a.end, locks.get(a.clubId)?.nonce);
      log(`[match-lock] ${d.dryRun ? "dry run: would " : ""}${what} ${a.clubId}: ${a.why}`);
      done.push(a);
    } catch (e) {
      error(`[match-lock] ${what} ${a.clubId}: ${(e as Error).message.split("\n")[0]}`);
      failed.push(a);
    }
  }
  return { done, failed };
}

/** fixtures of the given clubs from LOCK.lookbackS (8 days) back to the lookahead, with whether each result is applied */
export async function loadLockFixtures(db: Db, clubs: string[], now = new Date()): Promise<LockFixture[]> {
  if (!clubs.length) return [];
  const from = new Date(now.getTime() - LOCK.lookbackS * 1000);
  const to = new Date(now.getTime() + LOCK.lookaheadS * 1000);
  const rows = await db
    .select({ id: fixtures.id, sport: fixtures.sport, home: fixtures.home, away: fixtures.away, startTs: fixtures.startTs, status: fixtures.status })
    .from(fixtures)
    .where(and(gte(fixtures.startTs, from), lte(fixtures.startTs, to), or(inArray(fixtures.home, clubs), inArray(fixtures.away, clubs))));
  const ids = rows.map((r) => r.id);
  const applied = new Map(
    ids.length
      ? (await db.select({ id: results.fixtureId, at: results.appliedAt }).from(results).where(and(inArray(results.fixtureId, ids), isNotNull(results.appliedAt)))).map((r) => [r.id, Math.floor(r.at!.getTime() / 1000)] as const)
      : [],
  );
  return rows
    .filter((r) => r.startTs && r.home && r.away)
    .map((r) => ({ id: r.id, sport: r.sport ?? "", comp: safeComp(r.id), home: r.home!, away: r.away!, startS: Math.floor(r.startTs!.getTime() / 1000), applied: applied.has(r.id), appliedS: applied.get(r.id), status: r.status ?? undefined }));
}

function safeComp(id: string): string {
  try {
    return parseFixtureId(id).comp;
  } catch {
    return "";
  }
}
