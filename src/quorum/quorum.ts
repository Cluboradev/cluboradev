import { RESULTS } from "../spec/params.ts";
import type { Observation, ResultOutcome } from "../domain/types.ts";

/**
 * B§3 quorum: "Final score and status must match in 2 of 3 sources. A disagreement triggers
 * HOLD for that club and pages on-call."
 *
 * Only the latest observation per source counts. Outcomes:
 *   - quorum:  ≥ 2 sources report the same (home_score, away_score, status)
 *   - hold:    all 3 configured sources reported and no 2 of them agree (N-009)
 *   - pending: not enough reports yet
 */
export type QuorumResult =
  | { kind: "quorum"; outcome: ResultOutcome; quorumAt: Date; agreeing: string[]; dissenting: string[] }
  | { kind: "hold"; reports: Observation[] }
  | { kind: "pending"; reports: Observation[] };

export function outcomeKey(o: ResultOutcome): string {
  return `${o.homeScore ?? "-"}|${o.awayScore ?? "-"}|${o.status}`;
}

export function latestPerSource(obs: Observation[]): Observation[] {
  const m = new Map<string, Observation>();
  for (const o of obs) {
    const cur = m.get(o.source);
    if (!cur || cur.seenAt <= o.seenAt) m.set(o.source, o);
  }
  return [...m.values()];
}

export function evaluateQuorum(obs: Observation[], sources: readonly string[]): QuorumResult {
  if (sources.length < RESULTS.minSourcesPerSport)
    throw new Error(`need at least ${RESULTS.minSourcesPerSport} sources, got ${sources.length}`);
  const reports = latestPerSource(obs.filter((o) => sources.includes(o.source)));
  const groups = new Map<string, Observation[]>();
  for (const o of reports) {
    const k = outcomeKey(o);
    groups.set(k, [...(groups.get(k) ?? []), o]);
  }
  for (const g of groups.values()) {
    if (g.length >= RESULTS.quorumAgree) {
      const sorted = [...g].sort((a, b) => a.seenAt.getTime() - b.seenAt.getTime());
      const first = sorted[0]!;
      return {
        kind: "quorum",
        outcome: { homeScore: first.homeScore, awayScore: first.awayScore, status: first.status },
        // quorum is reached when the 2nd agreeing report arrived
        quorumAt: sorted[RESULTS.quorumAgree - 1]!.seenAt,
        agreeing: sorted.map((o) => o.source),
        dissenting: reports.filter((o) => !g.includes(o)).map((o) => o.source),
      };
    }
  }
  if (reports.length >= RESULTS.quorumOf) return { kind: "hold", reports };
  return { kind: "pending", reports };
}
