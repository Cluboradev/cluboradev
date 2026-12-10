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

export async function getJson(url: string, fetcher: typeof fetch = fetch, headers: Record<string, string> = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await fetcher(url, { headers: { "user-agent": "clubora-results/1.0", ...headers } });
  } catch (e) {
    throw new Error(`${redactUrl(url)} → ${(e as Error).name}`);
  }
  if (!res.ok) throw new Error(`${redactUrl(url)} → HTTP ${res.status}`);
  return res.json();
}
