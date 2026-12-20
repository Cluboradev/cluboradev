/**
 * Source probe (B§3 "at least 3 independent public sources"): runs every source of a sport for one
 * match day (and the next day, for late kick-offs in UTC), maps each report to that day's fixtures
 * with the worker's own directory and matcher, and counts how many sources reported each fixture
 * that has a stored result. Per competition it prints the fixtures with fewer than 3. Read only.
 *   bun --env-file=.env --env-file=.env.46630 scripts/source-probe.ts <sport> <YYYY-MM-DD>
 */
import { and, gte, lte, inArray } from "drizzle-orm";
import { connect } from "../src/db/client.ts";
import { fixtures, results } from "../src/db/schema.ts";
import { ADAPTERS } from "../src/services/worker.ts";
import { FixtureMatcher } from "../src/ingest/matcher.ts";
import { buildDirectory } from "../src/registry/directory.ts";
import { loadFootballHistory } from "../src/history/football.ts";
import { loadTennisHistory } from "../src/history/sports.ts";
import type { Fixture, Sport } from "../src/domain/types.ts";
import { sourceCounts } from "../src/ingest/source-probe.ts";

if (import.meta.main) {
  const [sport, date] = process.argv.slice(2) as [Sport, string];
  const { db, sql } = connect();
  const day = new Date(`${date}T00:00:00Z`);
  const fx = (await db.select().from(fixtures).where(and(gte(fixtures.startTs, new Date(day.getTime() - 12 * 3600e3)), lte(fixtures.startTs, new Date(day.getTime() + 36 * 3600e3))))).filter((f) => f.sport === sport && f.id.split(":")[2] === date);
  const done = new Set((fx.length ? await db.select({ id: results.fixtureId }).from(results).where(inArray(results.fixtureId, fx.map((f) => f.id))) : []).map((r) => r.id));
  const cal: Fixture[] = fx.map((f) => ({ id: f.id, sport, home: f.home!, away: f.away!, startTs: f.startTs!, status: f.status as never }));
  const dir = buildDirectory(loadFootballHistory(), [...loadTennisHistory().latestRank.keys()].map((k) => k.slice(4)));
  const m = new FixtureMatcher(dir, () => cal);
  const next = new Date(day.getTime() + 86_400_000).toISOString().slice(0, 10);
  const seen: { fixtureId: string; source: string }[] = [];
  const errors: string[] = [];
  for (const a of ADAPTERS[sport]())
    for (const d of [date, next]) {
      try {
        for (const r of await a.fetchDay(d)) { const o = m.toObservation(r, new Date()); if (o) seen.push({ fixtureId: o.fixtureId, source: o.source }); }
      } catch (e) { errors.push(`${a.source} ${d}: ${(e as Error).message.slice(0, 90)}`); }
    }
  const res = sourceCounts([...done], seen);
  for (const [c, v] of Object.entries(res)) console.log(`${c}: ${v.matches} results; reported by ${Object.entries(v.bySource).map(([s, n]) => `${s} ${n}`).join(", ") || "none"}; under 3: ${v.under3.length}${v.under3.length ? ` (${v.under3.slice(0, 3).join(", ")})` : ""}`);
  if (!done.size) console.log(`no stored results for ${sport} on ${date}`);
  for (const e of errors) console.log(`source error: ${e}`);
  await sql.end();
  process.exit(0);
}
