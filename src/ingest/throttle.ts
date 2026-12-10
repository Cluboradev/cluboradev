import type { SourceAdapter, SourceReport } from "./types.ts";

/**
 * Limits how often a source is called: at most once per interval per date, and only when
 * `when()` says it is needed (e.g. a fixture is waiting for a second report). Between calls the
 * last reports are reused (N-081).
 */
export function throttled(inner: SourceAdapter, opts: { minIntervalMs: number; when?: () => Promise<boolean> }): SourceAdapter {
  const last = new Map<string, { at: number; reports: SourceReport[] }>();
  return {
    source: inner.source,
    sport: inner.sport,
    parse: (p, c) => inner.parse(p, c),
    async fetchDay(date, fetcher) {
      const hit = last.get(date);
      if (hit && Date.now() - hit.at < opts.minIntervalMs) return hit.reports;
      if (opts.when && !(await opts.when())) return hit?.reports ?? [];
      const reports = await inner.fetchDay(date, fetcher);
      last.set(date, { at: Date.now(), reports });
      return reports;
    },
  };
}
