import type { Fixture, Observation, ResultStatus } from "../domain/types.ts";
import type { SourceReport } from "./types.ts";

/**
 * Maps a source report onto a fixture of the fixtures calendar (B§1 "fixtures calendar").
 * Both team names are resolved through the club directory; if only one side resolves, the
 * report still matches when that club has exactly one fixture in the window (N-019). The same
 * holds when both resolve but the pair is not in the calendar: an opponent outside the markets can
 * carry two shadow ids in the history (e.g. "PSV" and "PSV Eindhoven"), N-088.
 */
export interface ClubDirectory {
  resolve(sport: string, name: string): string | undefined; // → club id
}

export const MATCH_WINDOW_MS = 36 * 3600 * 1000;

/** Swaps home/away inside a status (for sources that list sides in their own order). */
export function flipStatus(s: ResultStatus): ResultStatus {
  return s.replace(/home|away/g, (x) => (x === "home" ? "away" : "home")) as ResultStatus;
}

/** Tennis and cricket sources list the two sides in their own order (N-036). */
const ORDER_FREE = new Set(["ten", "cri"]);

export class FixtureMatcher {
  constructor(private dir: ClubDirectory, private calendar: () => Fixture[]) {}

  match(r: SourceReport): Fixture | undefined {
    const h = this.dir.resolve(r.sport, r.homeName);
    const a = this.dir.resolve(r.sport, r.awayName);
    const near = this.calendar().filter((f) => f.sport === r.sport && Math.abs(f.startTs.getTime() - r.kickoff.getTime()) <= MATCH_WINDOW_MS);
    if (h && a) {
      const exact = near.find((f) => f.home === h && f.away === a);
      if (exact) return exact;
    }
    if (!h && !a) return undefined;
    const cands = near.filter((f) => (h && f.home === h) || (a && f.away === a));
    return cands.length === 1 ? cands[0] : undefined;
  }

  toObservation(r: SourceReport, seenAt: Date): Observation | undefined {
    const f = this.match(r);
    if (f) return { fixtureId: f.id, source: r.source, homeScore: r.homeScore, awayScore: r.awayScore, status: r.status, seenAt };
    if (!ORDER_FREE.has(r.sport)) return undefined;
    const g = this.match({ ...r, homeName: r.awayName, awayName: r.homeName });
    if (!g) return undefined;
    return { fixtureId: g.id, source: r.source, homeScore: r.awayScore, awayScore: r.homeScore, status: flipStatus(r.status), seenAt };
  }
}
