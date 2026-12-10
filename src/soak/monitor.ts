import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { SOAK, HIP3 } from "../spec/params.ts";
import { clampStep } from "../price/price-map.ts";

/**
 * 14-day soak (B§11 M5; O "Kill criteria" day 14: zero wrong Form Price updates and every result
 * update ≤ 15 min after full time). Measured from the B§9 tables over a time window (N-070):
 *
 *   wrongUpdates   results corrected after application where the change was not an official
 *                  award/forfeit (a wrong score or status went live), plus published prices
 *                  that left the clamp path toward the computed Form Price
 *   latency        applied_at − first final report (full time) per result; max and count > 15 min
 *   hcCadence      gaps between consecutive HyperCore pushes per club above 2 × 3 s
 *   sources        reports per source and how often each was the dissenting one
 *   holds          fixtures that reached HOLD (all three sources disagreed)
 */
export interface SoakReport {
  from: string;
  to: string;
  resultsApplied: number;
  wrongUpdates: { corrections: { fixtureId: string; note: string }[]; pushPathViolations: number; total: number };
  latency: { maxMs: number; over15min: { fixtureId: string; ms: number }[] };
  hcCadence: { pushes: number; gapsOver6s: number; maxGapMs: number };
  sources: Record<string, { reports: number; dissents: number }>;
  holds: number;
  pass: { zeroWrongUpdates: boolean; allWithin15min: boolean };
}

export async function soakReport(db: Db, from: Date, to: Date): Promise<SoakReport> {
  const f = sql`${from.toISOString()}::timestamptz`;
  const tt = sql`${to.toISOString()}::timestamptz`;
  const rows = <T,>(r: unknown) => r as unknown as T[];
  const applied = rows<{ fixture_id: string; applied_at: Date; note: string | null; status: string }>(
    await db.execute(sql`select fixture_id, applied_at, note, status from results where applied_at between ${f} and ${tt} and (note is null or note <> 'seeding replay')`),
  );
  const corrections = applied
    .filter((r) => r.note?.includes("official change") && r.status !== "awarded")
    .map((r) => ({ fixtureId: r.fixture_id, note: r.note! }));

  // latency: first final report → applied
  const lat = rows<{ fixture_id: string; ms: number }>(
    await db.execute(sql`
      select r.fixture_id, extract(epoch from (r.applied_at - min(o.seen_at))) * 1000 as ms
      from results r join result_obs o on o.fixture_id = r.fixture_id
      where r.applied_at between ${f} and ${tt} and (o.status like 'final%' or o.status like 'retired%' or o.status = 'awarded')
      group by r.fixture_id, r.applied_at`),
  ).map((r) => ({ fixtureId: r.fixture_id, ms: Number(r.ms) }));
  const over = lat.filter((l) => l.ms > SOAK.maxResultLatencyMs);

  // published prices must follow the clamp path toward the true price at push time
  const pushes = rows<{ club_id: string; venue: string; ts: Date | string; px: string }>(
    await db.execute(sql`select club_id, venue, ts, px from pushes where ts between ${f} and ${tt} and status in ('sent','dry-run') order by club_id, venue, ts`),
  );
  const truth = rows<{ club_id: string; ts: Date | string; form_price: string }>(
    await db.execute(sql`select club_id, ts, form_price from ratings where form_price is not null and ts <= ${tt} and club_id in (select distinct club_id from pushes where ts between ${f} and ${tt}) order by club_id, ts`),
  );
  const truthAt = (club: string, ts: Date) => {
    let px: number | undefined;
    for (const t of truth) if (t.club_id === club && new Date(t.ts) <= ts) px = Number(t.form_price);
    return px;
  };
  let violations = 0;
  let gaps = 0;
  let maxGap = 0;
  let hcCount = 0;
  const prev = new Map<string, { px: number; ts: Date }>();
  for (const raw of pushes) {
    const p = { ...raw, ts: new Date(raw.ts) };
    const k = `${p.venue}|${p.club_id}`;
    const px = Number(p.px);
    const t = truthAt(p.club_id, p.ts);
    const last = prev.get(k);
    if (t != null && last) {
      const expected = clampStep(last.px, t);
      if (Math.abs(expected - px) > 1e-6 * Math.max(1, px) && Math.abs(px - last.px) > 1e-9) violations++;
    }
    if (p.venue === "hc") {
      hcCount++;
      if (last) {
        const gap = p.ts.getTime() - last.ts.getTime();
        maxGap = Math.max(maxGap, gap);
        if (gap > 2 * HIP3.oraclePushIntervalMs) gaps++;
      }
    }
    prev.set(k, { px, ts: p.ts });
  }

  // sources: reports and dissent (latest report per source vs the applied outcome)
  const src = rows<{ source: string; reports: number; dissents: number }>(
    await db.execute(sql`
      with latest as (
        select distinct on (o.fixture_id, o.source) o.fixture_id, o.source, o.home_score, o.away_score, o.status
        from result_obs o where o.seen_at between ${f} and ${tt} order by o.fixture_id, o.source, o.seen_at desc)
      select l.source, count(*)::int as reports,
        sum(case when r.fixture_id is not null and (l.home_score is distinct from r.home_score or l.away_score is distinct from r.away_score or l.status <> r.status) then 1 else 0 end)::int as dissents
      from latest l left join results r on r.fixture_id = l.fixture_id group by l.source`),
  );
  const holds = rows<{ n: number }>(
    await db.execute(sql`
      select count(*)::int as n from (
        select fixture_id from (select distinct on (fixture_id, source) fixture_id, source, home_score, away_score, status from result_obs where seen_at between ${f} and ${tt} order by fixture_id, source, seen_at desc) x
        group by fixture_id having count(*) >= 3 and count(distinct (home_score, away_score, status)) = count(*)) h`),
  )[0]!.n;

  const total = corrections.length + violations;
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    resultsApplied: applied.length,
    wrongUpdates: { corrections, pushPathViolations: violations, total },
    latency: { maxMs: lat.reduce((m, l) => Math.max(m, l.ms), 0), over15min: over },
    hcCadence: { pushes: hcCount, gapsOver6s: gaps, maxGapMs: maxGap },
    sources: Object.fromEntries(src.map((s) => [s.source, { reports: s.reports, dissents: s.dissents }])),
    holds,
    pass: { zeroWrongUpdates: total === SOAK.maxWrongUpdates, allWithin15min: over.length === 0 },
  };
}
