/** B§4: R_new = R + K · M · (S − E);  E = 1 / (1 + 10^((R_opp − R − HFA)/400)) */

export function expected(r: number, rOpp: number, hfa: number): number {
  return 1 / (1 + Math.pow(10, (rOpp - r - hfa) / 400));
}

export function eloDelta(k: number, m: number, s: number, e: number): number {
  return k * m * (s - e);
}

/** Per-match rating change for both sides, as computed by a sport rule. */
export interface MatchDelta {
  home: number;
  away: number;
  /** extra rating series touched by the match (e.g. tennis surface ladders), keyed by series id */
  extra?: Record<string, number>;
}

/** S for the home side from a scoreline: 1 / 0.5 / 0 (win / draw / loss) */
export function scoreS(home: number, away: number): number {
  return home > away ? 1 : home < away ? 0 : 0.5;
}
