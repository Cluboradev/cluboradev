import { and, eq, lte, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { fixtures } from "../db/schema.ts";
import type { Fixture, MatchState } from "../domain/types.ts";
import type { Sport } from "../spec/params.ts";
import type { KV } from "../infra/kv.ts";
import { getJson } from "../ingest/types.ts";

/**
 * How long a game can last after kickoff: a day, test cricket six (the match lock's cap). A fixture still
 * "live" after this is not in play: it is waiting for sources (the results page, the board, results-missing).
 */
export const PLAY_WINDOW = sql`(case when id like 'cri:intl-test:%' then interval '6 days' else interval '1 day' end)`;
/** results-missing looks back this far; older unresolved fixtures are left to the record */
export const MISSING_LOOKBACK_DAYS = 14;

/** fixtures past their play window, kicked off in the last 14 days, with no result applied: newest first */
export async function missingResults(db: Db): Promise<{ id: string; startTs: Date }[]> {
  const rows = (await db.execute(sql`
    select f.id, f.start_ts from fixtures f
    where f.status in ('live', 'scheduled') and f.start_ts < now() - ${PLAY_WINDOW}
      and f.start_ts > now() - make_interval(days => ${MISSING_LOOKBACK_DAYS})
      and not exists (select 1 from results r where r.fixture_id = f.id and r.applied_at is not null)
    order by f.start_ts desc`)) as unknown as { id: string; start_ts: Date }[];
  return rows.map((r) => ({ id: r.id, startTs: new Date(r.start_ts) }));
}

/**
 * fixtures calendar + match-state (B§1). Scheduled fixtures become live at kick-off; results
 * move them to final / abandoned / awarded (pipeline). The calendar is upserted from schedule
 * sources (ESPN scoreboards) and can also be imported from a CSV (N-056).
 */
export async function upsertFixtures(db: Db, list: Fixture[]) {
  for (const f of list) {
    await db
      .insert(fixtures)
      .values({ id: f.id, sport: f.sport, home: f.home, away: f.away, startTs: f.startTs, status: f.status })
      .onConflictDoUpdate({ target: fixtures.id, set: { startTs: f.startTs } });
  }
}

export async function kickoffTick(db: Db, now = new Date()): Promise<number> {
  const r = await db
    .update(fixtures)
    .set({ status: "live" satisfies MatchState })
    .where(and(eq(fixtures.status, "scheduled"), lte(fixtures.startTs, now)))
    .returning({ id: fixtures.id });
  return r.length;
}

/** Fixtures the matcher considers: kick-off within the last 3 days or the next day. */
export async function calendarWindow(db: Db, now = new Date(), backDays = 3): Promise<Fixture[]> {
  const rows = await db
    .select()
    .from(fixtures)
    .where(and(gte(fixtures.startTs, new Date(now.getTime() - backDays * 86_400_000)), lte(fixtures.startTs, new Date(now.getTime() + 86_400_000))));
  return rows.map((f) => ({ id: f.id, sport: f.sport as Sport, home: f.home!, away: f.away!, startTs: f.startTs!, status: f.status as MatchState }));
}

export async function nextFixture(db: Db, clubId: string, now = new Date()) {
  const [f] = await db
    .select()
    .from(fixtures)
    .where(and(sql`(${fixtures.home} = ${clubId} or ${fixtures.away} = ${clubId})`, gte(fixtures.startTs, now), eq(fixtures.status, "scheduled")))
    .orderBy(fixtures.startTs)
    .limit(1);
  return f ?? null;
}

/**
 * Live mode banner (B§8): score of in-progress matches from a public score page (ESPN), cached
 * in KV for two minutes and never stored in the tables (B§3 stores final scores only).
 */
export interface LiveBanner {
  homeName: string;
  awayName: string;
  homeScore: string;
  awayScore: string;
  clock: string;
  updatedAt: string;
}

export function parseLiveEvents(payload: unknown): LiveBanner[] {
  const out: LiveBanner[] = [];
  for (const e of ((payload as { events?: any[] }).events ?? [])) {
    const c = e.competitions?.[0];
    if (c?.status?.type?.state !== "in") continue;
    const h = c.competitors.find((x: any) => x.homeAway === "home");
    const a = c.competitors.find((x: any) => x.homeAway === "away");
    if (!h || !a) continue;
    out.push({ homeName: h.team.displayName, awayName: a.team.displayName, homeScore: String(h.score ?? ""), awayScore: String(a.score ?? ""), clock: c.status.type.shortDetail ?? "", updatedAt: new Date().toISOString() });
  }
  return out;
}

export async function refreshLiveBanners(kv: KV, espnPaths: string[], fetcher: typeof fetch = fetch) {
  let n = 0;
  for (const path of espnPaths) {
    const j = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard`, fetcher);
    for (const b of parseLiveEvents(j)) {
      await kv.set(`clubora:live:${b.homeName}|${b.awayName}`, JSON.stringify(b), 120);
      n++;
    }
  }
  return n;
}
