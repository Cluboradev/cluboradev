import { and, eq, lte, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { fixtures } from "../db/schema.ts";
import type { Fixture, MatchState } from "../domain/types.ts";
import type { Sport } from "../spec/params.ts";
import type { KV } from "../infra/kv.ts";
import { getJson } from "../ingest/types.ts";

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
export async function calendarWindow(db: Db, now = new Date()): Promise<Fixture[]> {
  const rows = await db
    .select()
    .from(fixtures)
    .where(and(gte(fixtures.startTs, new Date(now.getTime() - 3 * 86_400_000)), lte(fixtures.startTs, new Date(now.getTime() + 86_400_000))));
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
