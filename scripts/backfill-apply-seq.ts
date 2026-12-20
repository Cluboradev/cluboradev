/**
 * Backfills results.apply_seq (N-127), the order results were applied in. Idempotent: only rows
 * without a number get one.
 *   - seeded results (note "seeding replay"): the exact order the seeding replay applied them, which
 *     is each sport's history order (src/history/seed-db.ts); sports are interleaved by match date
 *   - results applied live: after those, in applied_at order
 *   bun --env-file=.env --env-file=.env.46630 scripts/backfill-apply-seq.ts [--dry]
 */
import { sql as dsql } from "drizzle-orm";
import { connect, type Db } from "../src/db/client.ts";
import { loadFootballHistory } from "../src/history/football.ts";
import { loadNflHistory, loadNbaHistory, loadTennisHistory, loadCricketHistory } from "../src/history/sports.ts";

const SPORTS = ["fb", "nfl", "nba", "ten", "cri"] as const;

/** the seeding replay's order across sports: by match day, then sport, then history position */
export function seedOrder(hist: Record<string, { fixtureId: string; date: string }[]>): string[] {
  const all: { id: string; day: string; s: number; i: number }[] = [];
  SPORTS.forEach((sp, s) => (hist[sp] ?? []).forEach((m, i) => all.push({ id: m.fixtureId, day: m.date.slice(0, 10), s, i })));
  for (const sp of SPORTS) {
    const h = hist[sp] ?? [];
    for (let i = 1; i < h.length; i++) if (h[i]!.date.slice(0, 10) < h[i - 1]!.date.slice(0, 10)) throw new Error(`${sp} history is not in date order at ${h[i]!.fixtureId}: the replay order cannot be interleaved by day`);
  }
  all.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.s - b.s || a.i - b.i));
  return all.map((x) => x.id);
}

export async function backfill(db: Db, hist: Record<string, { fixtureId: string; date: string }[]>, dry = false) {
  const done = ((await db.execute(dsql`select count(*)::int as n from results where apply_seq is not null and note = 'seeding replay'`)) as unknown as { n: number }[])[0]!.n;
  let seeded = 0;
  if (!done) {
    const seededIds = new Set(((await db.execute(dsql`select fixture_id from results where note = 'seeding replay'`)) as unknown as { fixture_id: string }[]).map((r) => r.fixture_id));
    const order = seedOrder(hist).filter((id) => seededIds.has(id));
    if (order.length !== seededIds.size) throw new Error(`${seededIds.size - order.length} seeded results are not in the history files: not backfilled`);
    if (!dry)
      for (let i = 0; i < order.length; i += 5000) {
        const part = order.slice(i, i + 5000);
        const values = dsql.join(part.map((id, k) => dsql`(${id}, ${i + k + 1}::bigint)`), dsql`, `);
        await db.execute(dsql`update results r set apply_seq = v.seq from (values ${values}) as v(id, seq) where r.fixture_id = v.id and r.apply_seq is null`);
      }
    seeded = order.length;
  }
  const live = (await db.execute(dsql`select fixture_id from results where apply_seq is null and applied_at is not null order by applied_at, fixture_id`)) as unknown as { fixture_id: string }[];
  if (!dry && live.length) {
    const m = ((await db.execute(dsql`select coalesce(max(apply_seq), ${seeded})::bigint as m from results`)) as unknown as { m: string }[])[0]!.m;
    const base = Math.max(Number(m), seeded);
    for (let i = 0; i < live.length; i += 5000) {
      const part = live.slice(i, i + 5000);
      const values = dsql.join(part.map((r, k) => dsql`(${r.fixture_id}, ${base + i + k + 1}::bigint)`), dsql`, `);
      await db.execute(dsql`update results r set apply_seq = v.seq from (values ${values}) as v(id, seq) where r.fixture_id = v.id and r.apply_seq is null`);
    }
  }
  return { seeded, live: live.length };
}

if (import.meta.main) {
  const dry = process.argv.includes("--dry");
  const { db, sql } = connect();
  const hist = { fb: loadFootballHistory().matches, nfl: loadNflHistory().matches, nba: loadNbaHistory().matches, ten: loadTennisHistory().matches, cri: loadCricketHistory().matches };
  const r = await backfill(db, hist, dry);
  console.log(`${dry ? "would number" : "numbered"} ${r.seeded} seeded results (replay order) and ${r.live} results applied live (applied_at order)`);
  await sql.end();
}
