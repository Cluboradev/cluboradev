import { ELO } from "../spec/params.ts";
import type { ResultOutcome } from "../domain/types.ts";
import { expected, eloDelta, type MatchDelta } from "./core.ts";

const P = ELO.cri;

/** B§4: M = 1 + 0.5·min(margin_norm, 1), margin_norm = runs ÷ 50 or wickets ÷ 10 */
export function cricketM(margin: { runs?: number; wickets?: number }): number {
  const norm = margin.runs != null ? margin.runs / P.runsNorm : margin.wickets != null ? margin.wickets / P.wicketsNorm : 0;
  return 1 + P.marginWeight * Math.min(norm, 1);
}

/** Parses the cricket status vocabulary (N-005) into S for home and the margin. */
export function cricketOutcome(r: ResultOutcome): { sHome: number; margin: { runs?: number; wickets?: number } } | null {
  const s = r.status;
  let m: RegExpExecArray | null;
  if ((m = /^final_(home|away)_(runs|wkts):(\d+)$/.exec(s))) {
    const n = Number(m[3]);
    return { sHome: m[1] === "home" ? 1 : 0, margin: m[2] === "runs" ? { runs: n } : { wickets: n } };
  }
  switch (s) {
    case "final_so_home": // "A tie or super over counts as the official result"
      return { sHome: 1, margin: {} };
    case "final_so_away":
      return { sHome: 0, margin: {} };
    case "final_tie":
    case "final_draw":
      return { sHome: 0.5, margin: {} };
    case "awarded":
      // official result without a playing margin: M = 1 (N-028); winner from the score order
      if (r.homeScore == null || r.awayScore == null || r.homeScore === r.awayScore) return null;
      return { sHome: r.homeScore > r.awayScore ? 1 : 0, margin: {} };
    default:
      return null; // no_result, abandoned, postponed: no change
  }
}

export function cricketDelta(rHome: number, rAway: number, r: ResultOutcome): MatchDelta | null {
  const o = cricketOutcome(r);
  if (!o) return null;
  const e = expected(rHome, rAway, P.hfa);
  const d = eloDelta(P.k, cricketM(o.margin), o.sHome, e);
  return { home: d, away: -d };
}

/** B§4: separate T20-franchise and international ladders, selected by competition (N-006). */
export function cricketLadder(comp: string): (typeof P.ladders)[number] {
  return comp === "ipl" ? "t20-franchise" : "international";
}
