import { RESULTS } from "../spec/params.ts";
import type { ResultOutcome } from "../domain/types.ts";
import { outcomeKey, type QuorumResult } from "../quorum/quorum.ts";

/**
 * B§3 confirm window: "We wait 10 minutes after quorum before applying (catches VAR/TMO
 * corrections and data typos). Later official changes (awarded results, forfeits) are applied
 * as a normal result update with an audit note."
 */
export interface StoredResult {
  outcome: ResultOutcome;
  quorumAt: Date;
  appliedAt: Date | null;
}

export type ConfirmAction =
  | { kind: "wait" } // no quorum yet
  | { kind: "hold" } // sources disagree
  | { kind: "record"; outcome: ResultOutcome; quorumAt: Date; audit?: string } // new / changed quorum, window (re)starts
  | { kind: "waiting"; applyAt: Date } // inside the window
  | { kind: "apply"; outcome: ResultOutcome } // window elapsed, first application
  | { kind: "none" }; // already applied, unchanged

export function applyAt(quorumAt: Date): Date {
  return new Date(quorumAt.getTime() + RESULTS.confirmWindowMs);
}

export function confirmStep(q: QuorumResult, stored: StoredResult | null, now: Date): ConfirmAction {
  if (q.kind === "pending") return stored ? step(stored, now) : { kind: "wait" };
  if (q.kind === "hold") return stored?.appliedAt ? { kind: "none" } : { kind: "hold" };

  if (!stored) return { kind: "record", outcome: q.outcome, quorumAt: q.quorumAt };
  const changed = outcomeKey(q.outcome) !== outcomeKey(stored.outcome);
  if (changed) {
    // Official change after application: a normal result update with an audit note (N-013).
    // The applier computes the correction delta from the ratings already applied for the fixture.
    if (stored.appliedAt)
      return { kind: "record", outcome: q.outcome, quorumAt: q.quorumAt, audit: `official change: was ${describe(stored.outcome)}, now ${describe(q.outcome)}` };
    // the quorum outcome moved during the window: restart the window from the new quorum
    return { kind: "record", outcome: q.outcome, quorumAt: q.quorumAt };
  }
  return step(stored, now);
}

function step(stored: StoredResult, now: Date): ConfirmAction {
  if (stored.appliedAt) return { kind: "none" };
  const at = applyAt(stored.quorumAt);
  return now >= at ? { kind: "apply", outcome: stored.outcome } : { kind: "waiting", applyAt: at };
}

export function describe(o: ResultOutcome): string {
  return `${o.homeScore ?? "-"}-${o.awayScore ?? "-"} ${o.status}`;
}
