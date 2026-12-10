import { ELO, type Sport } from "../spec/params.ts";
import { footballRegressionDates, stepsBefore, type RegressionRule } from "../elo/regression.ts";
import type { RatingBook, RatingChange } from "../elo/engine.ts";
import type { KV } from "../infra/kv.ts";

/**
 * Off-season regression job (B§4), run daily at 00:00 UTC.
 *   football: 1–7 July; NFL: 7 days before Week 1; NBA: 7 days before tip-off.
 * NFL/NBA season starts come from the operator config (NFL_SEASON_START / NBA_SEASON_START,
 * yyyy-mm-dd, taken from the official calendar) (N-057). The step plan is fixed at the first step
 * and kept in KV so a restart mid-plan applies the same steps.
 */
export interface RegressionPlanState {
  sport: Sport;
  dates: string[];
  steps: Record<string, number>; // series → step delta
  done: string[];
}

export function regressionDatesFor(sport: Sport, year: number, seasonStart?: string): string[] {
  if (sport === "fb") return footballRegressionDates(year).map((d) => d.toISOString().slice(0, 10));
  if ((sport === "nfl" || sport === "nba") && seasonStart) {
    const rule = sport === "nfl" ? ELO.nfl.regression : ELO.nba.regression;
    return stepsBefore(new Date(`${seasonStart}T00:00:00Z`), rule.steps).map((d) => d.toISOString().slice(0, 10));
  }
  return []; // tennis: none; cricket: separate ladders, no regression rule
}

const ruleOf = (sport: Sport): RegressionRule | null => (sport === "fb" ? ELO.fb.regression : sport === "nfl" ? ELO.nfl.regression : sport === "nba" ? ELO.nba.regression : null);

export async function regressionTick(sport: Sport, book: RatingBook, kv: KV, today: string, seasonStart?: string): Promise<RatingChange[]> {
  const rule = ruleOf(sport);
  if (!rule) return [];
  const dates = regressionDatesFor(sport, Number(today.slice(0, 4)), seasonStart);
  if (!dates.includes(today)) return [];
  const key = `clubora:regress:${sport}:${dates[0]}`;
  const raw = await kv.get(key);
  let st: RegressionPlanState;
  if (raw) st = JSON.parse(raw);
  else {
    const plan = book.regressionPlan((s) => s.startsWith(`${sport}:`) && !s.includes("@"), rule);
    st = { sport, dates, steps: Object.fromEntries(plan), done: [] };
  }
  if (st.done.includes(today)) return [];
  const changes = book.applyRegressionStep(new Map(Object.entries(st.steps)), `regress:${sport}:${today}`, new Date(`${today}T00:00:00Z`));
  st.done.push(today);
  await kv.set(key, JSON.stringify(st));
  return changes;
}
