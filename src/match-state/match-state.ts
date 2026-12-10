import type { MatchState, ResultStatus } from "../domain/types.ts";

/**
 * B§1 match-state: scheduled / live / final / abandoned / awarded.
 * Result statuses map onto these five states (N-005): postponed, walkover and no_result are
 * "not played" outcomes and map to abandoned; retired_home|away is a completed (final) match.
 */
export function stateForResult(s: ResultStatus): MatchState {
  if (s === "awarded") return "awarded";
  if (s === "abandoned" || s === "postponed" || s === "walkover" || s === "no_result") return "abandoned";
  return "final";
}

const ALLOWED: Record<MatchState, MatchState[]> = {
  scheduled: ["live", "abandoned", "awarded", "final"],
  live: ["final", "abandoned", "awarded"],
  // official changes after full time: corrections and awarded results
  final: ["final", "awarded"],
  // abandoned / postponed: until replayed or officially awarded
  abandoned: ["scheduled", "live", "final", "awarded"],
  awarded: ["awarded", "final"],
};

export function canTransition(from: MatchState, to: MatchState): boolean {
  return from === to || ALLOWED[from].includes(to);
}

/** Live mode (B§8): price frozen until full time. */
export function priceFrozen(state: MatchState): boolean {
  return state === "live";
}
