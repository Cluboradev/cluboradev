/**
 * Results catch-up after an outage. The regular ingest reads today and yesterday (UTC) only, so a
 * game played while the worker was down for longer than a day was never read: it stayed "live",
 * with no result, and its clubs stayed locked until the 6-day lock cap (seen on 46630 after the
 * 2026-12-13 to 12-16 stop). The catch-up reads the days of every game of the last 7 days that
 * started over 3 hours ago and still has no final status, with a calendar window as wide, and feeds
 * the same quorum. It opens no live-result window: those games ended long ago.
 */
import { and, gte, inArray, lte, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { fixtures } from "../db/schema.ts";
import type { Sport } from "../spec/params.ts";
import type { SourceAdapter } from "../ingest/types.ts";
import { FixtureMatcher } from "../ingest/matcher.ts";
import { ingestSport, type IngestStats } from "./ingest.ts";
import { calendarWindow } from "./match-state.ts";
import type { Runtime } from "./worker.ts";

export const CATCHUP = {
  /** how far back unresolved games are looked for */
  maxDays: 7,
  /** a game counts as missed this long after its start */
  afterS: 3 * 3600,
  /** at most one catch-up pass per sport this often (the source budgets) */
  everyMs: 30 * 60_000,
} as const;

/** the UTC dates (YYYY-MM-DD) to read again for one sport: each missed game's own date and its UTC start date */
export function missedDates(rows: { id: string; startTs: Date }[], now: Date): string[] {
  const recent = new Set([0, 1].map((d) => new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10)));
  const out = new Set<string>();
  for (const r of rows) {
    const idDate = r.id.split(":")[2];
    for (const d of [idDate, r.startTs.toISOString().slice(0, 10)]) if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !recent.has(d)) out.add(d);
  }
  return [...out].sort();
}

export async function unresolved(db: Db, sport: Sport, now: Date) {
  return db
    .select({ id: fixtures.id, startTs: fixtures.startTs })
    .from(fixtures)
    .where(
      and(
        eq(fixtures.sport, sport),
        inArray(fixtures.status, ["live", "scheduled"]),
        gte(fixtures.startTs, new Date(now.getTime() - CATCHUP.maxDays * 86_400_000)),
        lte(fixtures.startTs, new Date(now.getTime() - CATCHUP.afterS * 1000)),
      ),
    ) as Promise<{ id: string; startTs: Date }[]>;
}

/** one catch-up pass for one sport; undefined when nothing was missed */
export async function catchUpSport(rt: Pick<Runtime, "db" | "kv" | "pipeline" | "dir">, sport: Sport, sources: SourceAdapter[], now = new Date()): Promise<(IngestStats & { dates: string[] }) | undefined> {
  const dates = missedDates(await unresolved(rt.db, sport, now), now);
  if (!dates.length) return undefined;
  const cal = await calendarWindow(rt.db, now, CATCHUP.maxDays + 1);
  const matcher = new FixtureMatcher(rt.dir, () => cal);
  const stats = await ingestSport(sport, sources, dates, { matcher, pipeline: rt.pipeline, kv: rt.kv });
  return { ...stats, dates };
}
