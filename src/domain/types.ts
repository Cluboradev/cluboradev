import type { Sport, MatchState } from "../spec/params.ts";
export type { Sport, MatchState };

/**
 * Result status vocabulary stored in result_obs.status and results.status (B§9 "status text").
 * The spec's status-rules table (B§3) is expressed with these values; see SPEC_NOTES N-005.
 *
 *   final                regulation result
 *   final_aet            after extra time (football) / overtime (NFL, NBA)
 *   final_pens_home      level after extra time, home won the shoot-out (football)
 *   final_pens_away      level after extra time, away won the shoot-out (football)
 *   final_so_home/away   cricket: tie decided by a super over
 *   final_home_runs:<n>  cricket: home side won by n runs (innings wins: the runs figure)
 *   final_away_runs:<n>  cricket: away side won by n runs
 *   final_home_wkts:<n>  cricket: home side won by n wickets
 *   final_away_wkts:<n>  cricket: away side won by n wickets
 *   final_draw           cricket: drawn Test
 *   final_tie            cricket: tie with no super over
 *   abandoned            match abandoned
 *   postponed            match postponed
 *   awarded              awarded / forfeit; scores carry the official margin
 *   walkover             tennis walkover
 *   retired_home|away    tennis: named side advanced on the opponent's retirement; scores = completed sets won
 *   no_result            cricket no result
 */
export type ResultStatus =
  | "final"
  | "final_aet"
  | "final_pens_home"
  | "final_pens_away"
  | "final_so_home"
  | "final_so_away"
  | `final_home_runs:${number}`
  | `final_away_runs:${number}`
  | `final_home_wkts:${number}`
  | `final_away_wkts:${number}`
  | "final_draw"
  | "final_tie"
  | "abandoned"
  | "postponed"
  | "awarded"
  | "walkover"
  | "retired_home"
  | "retired_away"
  | "no_result";

export interface Observation {
  fixtureId: string;
  source: string;
  homeScore: number | null;
  awayScore: number | null;
  status: ResultStatus;
  seenAt: Date;
}

export interface ResultOutcome {
  homeScore: number | null;
  awayScore: number | null;
  status: ResultStatus;
}

export interface Fixture {
  id: string;
  sport: Sport;
  home: string; // club id
  away: string; // club id
  startTs: Date;
  status: MatchState;
}

export function isFinalStatus(s: string): boolean {
  return s === "final" || s.startsWith("final_");
}
