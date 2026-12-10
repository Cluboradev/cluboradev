import { ELO } from "../spec/params.ts";
import type { ResultOutcome } from "../domain/types.ts";
import { expected, eloDelta, scoreS, type MatchDelta } from "./core.ts";

/** B§4 NFL: M = ln(|PD|+1) · 2.2 / ((ELO_W − ELO_L)·0.001 + 2.2) */
export function nflM(pointDiff: number, eloW: number, eloL: number): number {
  return (Math.log(Math.abs(pointDiff) + 1) * ELO.nfl.movA) / ((eloW - eloL) * ELO.nfl.movB + ELO.nfl.movA);
}

/** B§4 NBA: M = (MOV+3)^0.8 / (7.5 + 0.006·ΔElo_W) */
export function nbaM(mov: number, eloW: number, eloL: number): number {
  return Math.pow(Math.abs(mov) + ELO.nba.movAdd, ELO.nba.movExp) / (ELO.nba.movBase + ELO.nba.movSlope * (eloW - eloL));
}

/**
 * NFL / NBA results (B§3): OT counts normally; forfeits at the official margin once published;
 * postponed / abandoned: no change. ELO_W / ELO_L are the pre-match ratings of winner and loser
 * without home advantage (N-024). A tie has PD = 0, so M = 0 and ratings do not move (N-025).
 */
function usDelta(sport: "nfl" | "nba", rHome: number, rAway: number, r: ResultOutcome): MatchDelta | null {
  if (!(r.status === "final" || r.status === "final_aet" || r.status === "awarded")) return null;
  if (r.homeScore == null || r.awayScore == null) return null;
  const P = sport === "nfl" ? ELO.nfl : ELO.nba;
  const diff = r.homeScore - r.awayScore;
  const [w, l] = diff >= 0 ? [rHome, rAway] : [rAway, rHome];
  const m = sport === "nfl" ? nflM(diff, w, l) : nbaM(diff, w, l);
  const e = expected(rHome, rAway, P.hfa);
  const d = eloDelta(P.k, m, scoreS(r.homeScore, r.awayScore), e);
  return { home: d, away: -d };
}

export const nflDelta = (rHome: number, rAway: number, r: ResultOutcome) => usDelta("nfl", rHome, rAway, r);
export const nbaDelta = (rHome: number, rAway: number, r: ResultOutcome) => usDelta("nba", rHome, rAway, r);
