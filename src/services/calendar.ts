import { and, eq, gt, gte, lte, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clubs, fixtures } from "../db/schema.ts";
import type { Sport } from "../spec/params.ts";
import type { Fixture } from "../domain/types.ts";
import { fixtureId, slugOf } from "../domain/fixture-id.ts";
import type { ScheduleEntry, ScheduleSource } from "../ingest/types.ts";
import { EspnAdapter, espnUsStatus } from "../ingest/common/espn.ts";
import { FB_ESPN_LEAGUES } from "../ingest/fb/index.ts";
import { EspnTennisAdapter } from "../ingest/ten/index.ts";
import { EspnCricketAdapter } from "../ingest/cri/index.ts";
import { slugify } from "../registry/names.ts";
import { tennisNameKeys } from "../registry/ten.ts";
import { mapLimit } from "../infra/map-limit.ts";
export { mapLimit };

/**
 * Fixtures calendar (B§1 "fixtures calendar ─► match-state", N-056, N-088): loads upcoming and
 * recent fixtures for all five sports from the ESPN schedules, so live reports match their fixture
 * and flow into result_obs, quorum, the confirm window, Elo and the price map.
 *
 * Each fixture id carries its competition, as in the seeded history (N-006):
 *   football: EPL | LALIGA | BUND | SERIEA | LIGUE1 | UCL | CUP-<code>  (the K value, B§4)
 *   tennis:   <atp|wta>-<surface>                                       (surface rating)
 *   cricket:  ipl | intl-t20 | intl-odi | intl-test                     (the ladder)
 *   nfl/nba:  reg | post
 * NFL and NBA ids use the US Eastern date (as the history does); the rest the UTC date.
 */
export interface CalendarDirectory {
  resolve(sport: string, name: string): string | undefined;
  addRuntime(sport: string, name: string, id: string): void;
}

export const CALENDAR_SOURCES: Record<Sport, ScheduleSource[]> = {
  fb: [new EspnAdapter("fb", FB_ESPN_LEAGUES)],
  nfl: [new EspnAdapter("nfl", { nfl: "football/nfl" }, espnUsStatus)],
  nba: [new EspnAdapter("nba", { nba: "basketball/nba" }, espnUsStatus)],
  ten: [new EspnTennisAdapter()],
  cri: [new EspnCricketAdapter()],
};

/** days loaded around today: yesterday (late reports) to a week ahead */
export const CALENDAR_DAYS = { back: 1, ahead: 7 } as const;
/** schedule requests in flight at once (sport × date; each walks its leagues in turn) */
export const CALENDAR_PARALLEL = 4;

/** a calendar entry within this distance of an existing fixture of the same pair is the same match */
const SAME_MATCH_MS = 36 * 3600 * 1000;

const etDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
export const fixtureDate = (sport: Sport, kickoff: Date) => (sport === "nfl" || sport === "nba" ? etDate(kickoff) : kickoff.toISOString().slice(0, 10));

export function calendarDates(now: Date, days = CALENDAR_DAYS): string[] {
  const out: string[] = [];
  for (let i = -days.back; i <= days.ahead; i++) out.push(new Date(now.getTime() + i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

/** Club id for a side the directory does not know: an inactive club row, as the history's shadow clubs. */
function newSideId(sport: Sport, name: string): string {
  if (sport === "ten") {
    const [tour, n] = name.includes("|") ? (name.split("|") as [string, string]) : ["atp", name];
    return `ten:${tennisNameKeys(tour, n)[0]}`;
  }
  return `${sport}:${slugify(name)}`;
}

export interface CalendarStats {
  entries: number;
  upserted: number;
  existing: number; // already in the calendar under the seeded id
  skipped: number; // neither side known
  newClubs: number;
  /** matches the source shows under way before their listed time: started now (N-112) */
  startedEarly: number;
  errors: { sport: Sport; date: string; error: string }[];
}

/** Turns schedule entries into fixtures (pure apart from the directory names it adds). */
export function toFixtures(entries: ScheduleEntry[], dir: CalendarDirectory, known: (id: string) => boolean) {
  const out: { fixture: Fixture; newClubs: { id: string; sport: Sport; name: string }[]; started: boolean }[] = [];
  let skipped = 0;
  for (const e of entries) {
    let h = dir.resolve(e.sport, e.homeName);
    let a = dir.resolve(e.sport, e.awayName);
    // at least one side must be a club the ratings already know (a market or a rated opponent);
    // cricket: both, the ladder has only the registry's teams
    const hk = !!h && known(h);
    const ak = !!a && known(a);
    if (e.sport === "cri" ? !(hk && ak) : !(hk || ak)) {
      skipped++;
      continue;
    }
    const added: { id: string; sport: Sport; name: string }[] = [];
    if (!h) {
      h = newSideId(e.sport, e.homeName);
      dir.addRuntime(e.sport, e.homeName, h);
      added.push({ id: h, sport: e.sport, name: e.homeName.split("|").at(-1)! });
    }
    if (!a) {
      a = newSideId(e.sport, e.awayName);
      dir.addRuntime(e.sport, e.awayName, a);
      added.push({ id: a, sport: e.sport, name: e.awayName.split("|").at(-1)! });
    }
    if (h === a) {
      skipped++;
      continue;
    }
    const id = fixtureId({ sport: e.sport, comp: e.comp, date: fixtureDate(e.sport, e.kickoff), home: slugOf(h), away: slugOf(a) });
    out.push({ fixture: { id, sport: e.sport, home: h, away: a, startTs: e.kickoff, status: "scheduled" }, newClubs: added, started: !!e.started });
  }
  return { out, skipped };
}

/**
 * One calendar pass: fetches every sport's schedule for the dates (a few at a time; one failing
 * request never stops the rest), and upserts fixtures. A match already in the calendar under another id
 * (the seeded history, or a date written in another time zone) is not added twice.
 */
export async function loadCalendar(db: Db, dir: CalendarDirectory, dates: string[], sources: Partial<Record<Sport, ScheduleSource[]>> = CALENDAR_SOURCES, fetcher: typeof fetch = fetch, now = new Date()): Promise<CalendarStats> {
  const stats: CalendarStats = { entries: 0, upserted: 0, existing: 0, skipped: 0, newClubs: 0, startedEarly: 0, errors: [] };
  const jobs = (Object.entries(sources) as [Sport, ScheduleSource[]][]).flatMap(([sport, list]) => list.flatMap((s) => dates.map((date) => ({ sport, s, date }))));
  const lists = await mapLimit(jobs, CALENDAR_PARALLEL, async (j) => {
    try {
      return await j.s.fetchSchedule(j.date, fetcher);
    } catch (e) {
      stats.errors.push({ sport: j.sport, date: j.date, error: (e as Error).message });
      return [];
    }
  });
  const seen = new Set<string>();
  const entries = lists.flat().filter((e) => {
    const k = `${e.sport}|${e.sourceEventId}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  stats.entries = entries.length;
  if (!entries.length) return stats;

  const knownIds = new Set((await db.select({ id: clubs.id }).from(clubs)).map((r) => r.id));
  const { out, skipped } = toFixtures(entries, dir, (id) => knownIds.has(id));
  stats.skipped = skipped;

  const t = out.map((x) => x.fixture.startTs.getTime());
  const near = out.length
    ? await db
        .select({ id: fixtures.id, home: fixtures.home, away: fixtures.away, startTs: fixtures.startTs })
        .from(fixtures)
        .where(and(gte(fixtures.startTs, new Date(Math.min(...t) - SAME_MATCH_MS)), lte(fixtures.startTs, new Date(Math.max(...t) + SAME_MATCH_MS))))
    : [];
  // a match the source shows under way or over starts no later than now and is live (N-112): a tennis
  // order of play can run ahead of its listed times, and the lock must begin with the first live report
  const markStarted = async (id: string) => {
    const r = await db
      .update(fixtures)
      .set({ startTs: sql`least(${fixtures.startTs}, ${now.toISOString()}::timestamptz)`, status: sql`case when ${fixtures.status} = 'scheduled' then 'live' else ${fixtures.status} end` })
      .where(and(eq(fixtures.id, id), or(gt(fixtures.startTs, now), eq(fixtures.status, "scheduled"))))
      .returning({ id: fixtures.id });
    stats.startedEarly += r.length;
  };
  for (const { fixture: f, newClubs, started } of out) {
    const same = near.find((n) => n.id !== f.id && n.startTs && Math.abs(n.startTs.getTime() - f.startTs.getTime()) <= SAME_MATCH_MS && ((n.home === f.home && n.away === f.away) || (n.home === f.away && n.away === f.home)));
    if (same) {
      stats.existing++;
      if (started) await markStarted(same.id);
      continue;
    }
    for (const c of newClubs) {
      if (knownIds.has(c.id)) continue;
      await db.insert(clubs).values({ id: c.id, sport: c.sport, name: c.name, active: false }).onConflictDoNothing();
      knownIds.add(c.id);
      stats.newClubs++;
    }
    // a fixture already loaded keeps its status (live/final); only the kick-off time moves, and a
    // match that has started never moves later again (its start may be the moment it was seen live)
    await db
      .insert(fixtures)
      .values({ id: f.id, sport: f.sport, home: f.home, away: f.away, startTs: f.startTs, status: "scheduled" })
      .onConflictDoUpdate({ target: fixtures.id, set: { startTs: sql`case when ${fixtures.status} = 'scheduled' then excluded.start_ts else least(${fixtures.startTs}, excluded.start_ts) end` } });
    if (started) await markStarted(f.id);
    near.push({ id: f.id, home: f.home, away: f.away, startTs: f.startTs });
    stats.upserted++;
  }
  return stats;
}
