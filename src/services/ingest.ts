import type { Sport } from "../spec/params.ts";
import type { SourceAdapter, SourceReport } from "../ingest/types.ts";
import type { FixtureMatcher } from "../ingest/matcher.ts";
import type { ResultsPipeline } from "../pipeline/pipeline.ts";
import type { KV } from "../infra/kv.ts";
import { isFinalStatus } from "../domain/types.ts";

/**
 * results-ingest-{fb,nfl,nba,ten,cri} (B§1): polls each public source, matches reports to the
 * fixtures calendar and feeds the quorum. A report is stored in result_obs only when a source's
 * report for a fixture changes, so polling does not duplicate rows. The first final report of a
 * fixture is full time: `onFullTime` opens the pool's live-result window (B§7).
 */
export interface IngestDeps {
  matcher: FixtureMatcher;
  pipeline: ResultsPipeline;
  kv: KV;
  onFullTime?: (fixtureId: string, at: Date) => Promise<void>;
  now?: () => Date;
}

export interface IngestStats {
  reports: number;
  observed: number;
  unchanged: number;
  unmatched: SourceReport[];
  errors: { source: string; error: string }[];
}

const lastKey = (fixtureId: string) => `clubora:obs:last:${fixtureId}`;

export async function ingestReports(reports: SourceReport[], d: IngestDeps, stats: IngestStats) {
  const now = d.now?.() ?? new Date();
  for (const r of reports) {
    stats.reports++;
    const o = d.matcher.toObservation(r, now);
    if (!o) {
      stats.unmatched.push(r);
      continue;
    }
    const key = `${o.homeScore}|${o.awayScore}|${o.status}`;
    const last = await d.kv.hgetall(lastKey(o.fixtureId));
    if (last[o.source] === key) {
      stats.unchanged++;
      continue;
    }
    const firstFinal = Object.keys(last).length === 0 && (isFinalStatus(o.status) || o.status.startsWith("retired"));
    await d.kv.hset(lastKey(o.fixtureId), o.source, key);
    await d.pipeline.observe(o, now);
    stats.observed++;
    if (firstFinal && d.onFullTime) await d.onFullTime(o.fixtureId, now);
  }
}

export async function ingestSport(sport: Sport, sources: SourceAdapter[], dates: string[], d: IngestDeps): Promise<IngestStats> {
  const stats: IngestStats = { reports: 0, observed: 0, unchanged: 0, unmatched: [], errors: [] };
  for (const s of sources) {
    for (const date of dates) {
      try {
        const reports = (await s.fetchDay(date)).filter((r) => r.sport === sport);
        await ingestReports(reports, d, stats);
      } catch (e) {
        // one failing source never stops the others (quorum needs only 2 of 3)
        stats.errors.push({ source: s.source, error: (e as Error).message });
      }
    }
  }
  return stats;
}
