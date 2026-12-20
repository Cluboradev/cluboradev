import type { Sport } from "../spec/params.ts";
import type { ResultStatus } from "../domain/types.ts";

/**
 * A final-score report from one public source, before it is matched to a calendar fixture.
 * B§3: final scores only, no play-by-play, no licensed live-stats feeds. Adapters emit only
 * terminal statuses; in-progress matches are dropped.
 */
export interface SourceReport {
  source: string;
  sport: Sport;
  comp: string;
  homeName: string;
  awayName: string;
  kickoff: Date;
  homeScore: number | null;
  awayScore: number | null;
  status: ResultStatus;
  sourceEventId?: string;
}

/**
 * One scheduled (or already played) event from a schedule source, for the fixtures calendar
 * (B§1 "fixtures calendar", N-056/N-088). Any status: upcoming, live or finished.
 */
export interface ScheduleEntry {
  sport: Sport;
  comp: string; // football league or cup, tennis "<tour>-<surface>", cricket ladder comp, nfl/nba reg|post
  homeName: string;
  awayName: string;
  kickoff: Date;
  sourceEventId: string;
  /**
   * the source shows the match under way or over (not postponed or cancelled). The calendar then
   * starts it no later than now, so it is locked from the first live report even when its listed
   * time (tennis order of play) is later (N-112).
   */
  started?: boolean;
}

/** ESPN status → started: state "in", or "post" unless postponed or cancelled (N-112) */
export function espnStarted(s: { state?: string; name?: string; completed?: boolean } | undefined): boolean {
  if (!s) return false;
  if (/POSTPONED|CANCEL|SUSPENDED_BEFORE|SCHEDULED/i.test(s.name ?? "") && s.state !== "in") return false;
  return s.state === "in" || s.state === "post" || s.completed === true;
}

export interface ScheduleSource {
  readonly source: string;
  readonly sport: Sport;
  fetchSchedule(date: string, fetcher?: typeof fetch): Promise<ScheduleEntry[]>;
}

export interface SourceAdapter {
  readonly source: string;
  readonly sport: Sport;
  /** parse one raw payload into reports (pure; used by tests with recorded payloads) */
  parse(payload: unknown, comp: string): SourceReport[];
  /** fetch and parse all finals for a UTC date across the sport's competitions */
  fetchDay(date: string, fetcher?: typeof fetch): Promise<SourceReport[]>;
}

/** URL fit to log: no query string (CricketData.org key) and no TheSportsDB path key. */
export function redactUrl(url: string): string {
  return url.split("?")[0]!.replace(/\/json\/[^/]+\//, "/json/***/");
}

/**
 * Every source request gives up after this long, so one hanging source (N-082: a TLS handshake that
 * never completes) cannot hold up the worker's jobs.
 */
export const SOURCE_TIMEOUT_MS = 20_000;

export async function getJson(url: string, fetcher: typeof fetch = fetch, headers: Record<string, string> = {}, timeoutMs = SOURCE_TIMEOUT_MS): Promise<unknown> {
  let res: Response;
  try {
    res = await fetcher(url, { headers: { "user-agent": "clubora-results/1.0", ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`${redactUrl(url)} → ${(e as Error).name}`);
  }
  if (!res.ok) throw new Error(`${redactUrl(url)} → HTTP ${res.status}`);
  return res.json();
}

/**
 * Large result files (nflverse games, tennis-data workbooks, the Cricsheet archive): fetched at
 * most once per DOWNLOAD_CACHE_MS and shared by every job and date. A stale copy is served while
 * the next one downloads in the background, so a slow file host never holds up an ingest (N-088).
 */
export const DOWNLOAD_CACHE_MS = 10 * 60_000;
/** a background download may take this long (2 MB took 128 s from a slow link) */
export const BACKGROUND_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
type Cached = { at: number; body?: ArrayBuffer; pending?: Promise<ArrayBuffer> };
const downloads = new WeakMap<typeof fetch, Map<string, Cached>>();

export async function cachedDownload(url: string, fetcher: typeof fetch = fetch, ttlMs = DOWNLOAD_CACHE_MS, now = Date.now(), waitMs = SOURCE_TIMEOUT_MS): Promise<ArrayBuffer> {
  if (!downloads.has(fetcher)) downloads.set(fetcher, new Map());
  const cache = downloads.get(fetcher)!;
  const e = cache.get(url) ?? { at: 0 };
  cache.set(url, e);
  if (e.body && now - e.at < ttlMs) return e.body;
  if (!e.pending) {
    e.pending = (async () => {
      const res = await fetcher(url, { headers: { "user-agent": "clubora-results/1.0" }, signal: AbortSignal.timeout(BACKGROUND_DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
      return res.arrayBuffer();
    })();
    e.pending.then(
      (b) => Object.assign(e, { body: b, at: Date.now(), pending: undefined }),
      () => Object.assign(e, { pending: undefined }),
    );
  }
  if (e.body) return e.body;
  // first download: wait a while, then let this round go without the file (it keeps downloading)
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${new URL(url).host}: still downloading`)), waitMs)));
  try {
    return await Promise.race([e.pending!, late]);
  } finally {
    clearTimeout(timer);
  }
}
