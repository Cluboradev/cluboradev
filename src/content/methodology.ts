import { ELO, PRICE, RESULTS, type Sport } from "../spec/params.ts";
import type { ScaleChange } from "../price/price-map.ts";
import { NOT_AFFILIATED } from "./legal.ts";

/** Text served by GET /v1/methodology/:sport (B§10). Generated from src/spec/params.ts. */
export interface Methodology {
  sport: Sport;
  formula: { rating: string; expected: string; price: string };
  k: string;
  hfa: number;
  margin: string;
  offSeason: string;
  scale: number;
  scheduledScaleChanges: { scale: number; effectiveAt: string; announcedAt: string }[];
  clamp: string;
  results: string[];
  statusRules: string[];
  notAffiliated: string;
}

const NAMES: Record<Sport, string> = { fb: "Football", nfl: "American football (NFL)", nba: "Basketball (NBA)", ten: "Tennis", cri: "Cricket" };

const SPORT_TEXT: Record<Sport, { k: string; hfa: number; margin: string; offSeason: string; status: string[] }> = {
  fb: {
    k: `${ELO.fb.kLeague} (league), ${ELO.fb.kCup} (Champions League, domestic cups)`,
    hfa: ELO.fb.hfa,
    margin: "M = 1 if goal difference <= 1; 1.5 if 2; (11 + d)/8 if >= 3",
    offSeason: `Ratings regress ${ELO.fb.regression.fraction * 100}% toward ${ELO.fb.regression.target}, in ${ELO.fb.regression.steps} equal daily steps on 1-7 July (00:00 UTC).`,
    status: [
      `A shoot-out win counts as a draw plus a ${RESULTS.footballShootoutBonus} bonus (S = 0.6 / 0.4) when the score after extra time is level.`,
      `Awarded or forfeited matches count as ${RESULTS.footballAwardedScore.join("-")} once the governing body publishes them.`,
      "Abandoned or postponed matches change nothing until replayed or officially awarded.",
      "League points deductions do not affect ratings.",
    ],
  },
  nfl: {
    k: `${ELO.nfl.k}`,
    hfa: ELO.nfl.hfa,
    margin: "M = ln(|PD| + 1) * 2.2 / ((ELO_W - ELO_L) * 0.001 + 2.2)",
    offSeason: `Ratings regress 1/3 toward ${ELO.nfl.regression.target}, in ${ELO.nfl.regression.steps} equal daily steps before Week 1.`,
    status: ["Overtime counts normally.", "Forfeits count at the official margin once published.", "Postponed games change nothing until played or officially awarded."],
  },
  nba: {
    k: `${ELO.nba.k}`,
    hfa: ELO.nba.hfa,
    margin: "M = (MOV + 3)^0.8 / (7.5 + 0.006 * dElo_W)",
    offSeason: `Ratings regress 1/4 toward ${ELO.nba.regression.target}, in ${ELO.nba.regression.steps} equal daily steps before the opening tip-off.`,
    status: ["Overtime counts normally.", "Forfeits count at the official margin once published.", "Postponed games change nothing until played or officially awarded."],
  },
  ten: {
    k: "250 / (n + 5)^0.4, n = career matches",
    hfa: ELO.ten.hfa,
    margin: `M = 1 + ${ELO.ten.setBonusPerSet} per set of margin, at most +${ELO.ten.setBonusMax}`,
    offSeason: "No off-season regression. The expected score uses a 50/50 blend of the overall and the surface rating.",
    status: ["Walkovers are ignored.", `Retirements count only if at least ${RESULTS.tennisRetirementMinSets} set was completed.`],
  },
  cri: {
    k: `${ELO.cri.k}`,
    hfa: ELO.cri.hfa,
    margin: `M = 1 + 0.5 * min(margin_norm, 1), margin_norm = runs / ${ELO.cri.runsNorm} or wickets / ${ELO.cri.wicketsNorm}`,
    offSeason: "Separate T20-franchise and international ladders.",
    status: ["No result: no change.", "A tie or super over counts as the official result."],
  },
};

export function methodology(sport: Sport, scheduled: ScaleChange[] = []): Methodology {
  const t = SPORT_TEXT[sport];
  return {
    sport,
    formula: {
      rating: "R_new = R + K * M * (S - E), S = 1 / 0.5 / 0 (win / draw / loss)",
      expected: "E = 1 / (1 + 10^((R_opp - R - HFA) / 400))",
      price: `Form Price = ${PRICE.base} * exp((R - ${PRICE.center}) / S), S = ${PRICE.scale[sport]} for ${NAMES[sport]}`,
    },
    k: t.k,
    hfa: t.hfa,
    margin: t.margin,
    offSeason: t.offSeason,
    scale: PRICE.scale[sport],
    scheduledScaleChanges: scheduled
      .filter((c) => c.sport === sport)
      .map((c) => ({ scale: c.scale, effectiveAt: c.effectiveAt.toISOString(), announcedAt: c.announcedAt.toISOString() })),
    clamp: `Each published update moves at most ${PRICE.perUpdateClamp * 100}% from the last published price; larger moves are applied over several pushes and always reach the computed value. S changes only at season boundaries with ${PRICE.scaleChangeNoticeDays} days' notice.`,
    results: [
      `At least ${RESULTS.minSourcesPerSport} independent public sources; final scores only.`,
      `A result is accepted when final score and status match in ${RESULTS.quorumAgree} of ${RESULTS.quorumOf} sources; a disagreement holds the club's market.`,
      `Accepted results apply ${RESULTS.confirmWindowMs / 60000} minutes after quorum. Later official changes apply as a normal update with an audit note.`,
    ],
    statusRules: t.status,
    notAffiliated: NOT_AFFILIATED,
  };
}
