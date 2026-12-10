import { ELO, type Sport } from "../spec/params.ts";
import { RatingBook, type RatingChange } from "../elo/engine.ts";
import { RULES } from "../elo/rules/index.ts";
import { stepsBefore, type RegressionRule } from "../elo/regression.ts";
import type { HistMatch } from "./football.ts";

export interface SportReplay {
  book: RatingBook;
  changes: RatingChange[];
  matchesApplied: number;
  regressionSteps: number;
}

/**
 * Replays a sport's history through the live rating rules. For NFL / NBA the off-season
 * regression runs 7 daily steps before each season's first game (B§4), except the first season.
 */
export function replaySport(sport: Sport, matches: HistMatch[], seasonStarts: string[] = [], keepChanges = false): SportReplay {
  const book = new RatingBook({ [sport]: RULES[sport] });
  const changes: RatingChange[] = [];
  const rule: RegressionRule | null = sport === "nfl" ? ELO.nfl.regression : sport === "nba" ? ELO.nba.regression : null;
  const regs: { date: string; step: number }[] = [];
  if (rule)
    for (const s of seasonStarts.slice(1))
      stepsBefore(new Date(`${s}T00:00:00Z`), rule.steps).forEach((d, i) => regs.push({ date: d.toISOString().slice(0, 10), step: i }));
  regs.sort((a, b) => (a.date < b.date ? -1 : 1));
  let ri = 0;
  let plan: Map<string, number> | null = null;
  const until = (date: string) => {
    while (ri < regs.length && regs[ri]!.date <= date) {
      const g = regs[ri]!;
      if (g.step === 0) plan = book.regressionPlan((s) => s.startsWith(`${sport}:`), rule!);
      const ch = book.applyRegressionStep(plan!, `regress:${sport}:${g.date}`, new Date(`${g.date}T00:00:00Z`));
      if (keepChanges) changes.push(...ch);
      ri++;
    }
  };
  for (const m of matches) {
    until(m.date);
    const ch = book.applyResult(m.fixtureId, m.outcome, new Date(`${m.date}T12:00:00Z`));
    if (keepChanges) changes.push(...ch);
  }
  return { book, changes, matchesApplied: matches.length, regressionSteps: ri };
}
