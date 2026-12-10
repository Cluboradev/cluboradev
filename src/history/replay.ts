import { ELO } from "../spec/params.ts";
import { RatingBook, type RatingChange } from "../elo/engine.ts";
import { footballRule } from "../elo/rules/football.ts";
import { footballRegressionDates } from "../elo/regression.ts";
import { loadFootballHistory, type HistMatch } from "./football.ts";

export interface ReplayResult {
  book: RatingBook;
  changes: RatingChange[];
  matchesApplied: number;
  regressionSteps: number;
  firstDate: string;
  lastDate: string;
}

/** Event stream: results interleaved with football's July regression steps (B§4). */
export function replayFootball(matches: HistMatch[] = loadFootballHistory().matches, keepChanges = false): ReplayResult {
  const book = new RatingBook({ fb: footballRule });
  const changes: RatingChange[] = [];
  const first = matches[0]!.date;
  const last = matches.at(-1)!.date;
  const firstYear = Number(first.slice(0, 4));
  const lastYear = Number(last.slice(0, 4));
  // regression dates strictly after the first match (nothing to regress before history starts)
  const regs: { date: string; step: number; year: number }[] = [];
  for (let y = firstYear; y <= lastYear; y++)
    footballRegressionDates(y).forEach((d, i) => {
      const iso = d.toISOString().slice(0, 10);
      if (iso > first && iso <= last) regs.push({ date: iso, step: i, year: y });
    });

  let ri = 0;
  let plan: Map<string, number> | null = null;
  let applied = 0;
  const runRegsUntil = (date: string) => {
    // regression steps run at 00:00 UTC, before any match on that date
    while (ri < regs.length && regs[ri]!.date <= date) {
      const g = regs[ri]!;
      if (g.step === 0) plan = book.regressionPlan((s) => s.startsWith("fb:"), ELO.fb.regression);
      const ch = book.applyRegressionStep(plan!, `regress:fb:${g.date}`, new Date(`${g.date}T00:00:00Z`));
      if (keepChanges) changes.push(...ch);
      ri++;
    }
  };
  for (const m of matches) {
    runRegsUntil(m.date);
    const ch = book.applyResult(m.fixtureId, m.outcome, new Date(`${m.date}T12:00:00Z`));
    if (keepChanges) changes.push(...ch);
    applied++;
  }
  runRegsUntil(last);
  return { book, changes, matchesApplied: applied, regressionSteps: ri, firstDate: first, lastDate: last };
}
