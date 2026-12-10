import { ELO, RESULTS } from "../spec/params.ts";
import type { ResultOutcome } from "../domain/types.ts";
import { expected } from "./core.ts";

const P = ELO.ten;

/** B§4: K = 250/(n+5)^0.4, n = career matches (before this match) */
export function tennisK(n: number): number {
  return P.kNum / Math.pow(n + P.kOffset, P.kExp);
}

/** B§4: M = 1 + 0.1 per set of margin, max +0.2 (N-026: a negative margin gives no bonus) */
export function tennisM(setsWinner: number, setsLoser: number): number {
  return 1 + Math.min(P.setBonusPerSet * Math.max(setsWinner - setsLoser, 0), P.setBonusMax);
}

/** 50/50 blend of overall and surface rating (B§4) */
export function blended(overall: number, surface: number): number {
  return P.overallWeight * overall + P.surfaceWeight * surface;
}

/** B§3: walkover ignored; retirement counts only if ≥ 1 set was completed. */
export function tennisCounts(r: ResultOutcome): boolean {
  if (r.homeScore == null || r.awayScore == null) return false;
  if (r.status === "final") return r.homeScore !== r.awayScore;
  if (r.status === "retired_home" || r.status === "retired_away") return r.homeScore + r.awayScore >= RESULTS.tennisRetirementMinSets;
  return false; // walkover, postponed, abandoned, ...
}

export interface TennisPre {
  homeOverall: number;
  homeSurface: number;
  awayOverall: number;
  awaySurface: number;
  homeN: number;
  awayN: number;
}

/**
 * Rating changes for both ladders of both players. Scores are sets won. In a retirement the
 * player who advanced is the winner, whatever the completed sets say (status retired_home|away,
 * N-027); the set margin is then taken from the winner's side and may be zero or negative.
 */
export function tennisDelta(pre: TennisPre, r: ResultOutcome) {
  if (!tennisCounts(r)) return null;
  const hs = r.homeScore!;
  const as = r.awayScore!;
  const homeWon = r.status === "retired_home" ? true : r.status === "retired_away" ? false : hs > as;
  const m = homeWon ? tennisM(hs, as) : tennisM(as, hs);
  const eHome = expected(blended(pre.homeOverall, pre.homeSurface), blended(pre.awayOverall, pre.awaySurface), P.hfa);
  const sHome = homeWon ? 1 : 0;
  const dHome = tennisK(pre.homeN) * m * (sHome - eHome);
  const dAway = tennisK(pre.awayN) * m * (1 - sHome - (1 - eHome));
  return { home: dHome, away: dAway };
}
