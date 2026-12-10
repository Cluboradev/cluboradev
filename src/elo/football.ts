import { ELO, RESULTS } from "../spec/params.ts";
import type { ResultOutcome } from "../domain/types.ts";
import { expected, eloDelta, scoreS, type MatchDelta } from "./core.ts";

const P = ELO.fb;

/** B§4: K 20 (league), 25 (Champions League, domestic cups). comp from the fixture id (N-006). */
export function footballK(comp: string): number {
  return comp === "UCL" || comp.startsWith("CUP-") ? P.kCup : P.kLeague;
}

/** B§4: M = 1 if goal diff <= 1; 1.5 if 2; (11 + d)/8 if >= 3 */
export function footballM(goalDiff: number): number {
  const d = Math.abs(goalDiff);
  if (d <= 1) return 1;
  if (d === 2) return 1.5;
  return (11 + d) / 8;
}

/**
 * Applies the B§3 status rules for football and returns the rating change, or null when the
 * result causes no change (abandoned / postponed / unknown).
 */
export function footballDelta(
  comp: string,
  rHome: number,
  rAway: number,
  r: ResultOutcome,
): MatchDelta | null {
  let hs = r.homeScore;
  let as = r.awayScore;
  switch (r.status) {
    case "abandoned":
    case "postponed":
      return null; // no change until replayed or officially awarded
    case "awarded":
      // "Apply as a 3-0 (football)": the side the official result favours gets 3-0 (N-007)
      if (hs == null || as == null || hs === as) return null;
      [hs, as] = hs > as ? [...RESULTS.footballAwardedScore] : [RESULTS.footballAwardedScore[1], RESULTS.footballAwardedScore[0]];
      break;
    case "final":
    case "final_aet":
    case "final_pens_home":
    case "final_pens_away":
      break;
    default:
      return null;
  }
  if (hs == null || as == null) return null;

  const k = footballK(comp);
  const m = footballM(hs - as);
  const e = expected(rHome, rAway, P.hfa);
  let s = scoreS(hs, as);
  // Shoot-out: "counts as a draw plus a 0.1 bonus" when level after extra time (N-008)
  if (hs === as && r.status === "final_pens_home") s = 0.5 + RESULTS.footballShootoutBonus;
  if (hs === as && r.status === "final_pens_away") s = 0.5 - RESULTS.footballShootoutBonus;
  const dHome = eloDelta(k, m, s, e);
  return { home: dHome, away: -dHome };
}
