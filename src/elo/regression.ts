import { ELO } from "../spec/params.ts";

/**
 * B§4 off-season regression, applied over N equal steps (N-011): the total move is
 * fraction · (target − R_at_first_step), split evenly over the steps. Steps run on the
 * dates of the plan, announced in advance (O "How the Form Price works" 5).
 */
export interface RegressionRule {
  fraction: number;
  target: number;
  steps: number;
}

export function regressionStepDelta(ratingAtStart: number, rule: RegressionRule): number {
  return (rule.fraction * (rule.target - ratingAtStart)) / rule.steps;
}

export function regressTotal(rating: number, rule: RegressionRule): number {
  let r = rating;
  const step = regressionStepDelta(rating, rule);
  for (let i = 0; i < rule.steps; i++) r += step;
  return r;
}

const DAY_MS = 86_400_000;

function utcDay(y: number, m: number, d: number): Date {
  return new Date(Date.UTC(y, m - 1, d));
}

/** Football: 7 daily steps in July → 1..7 July, 00:00 UTC (N-011). */
export function footballRegressionDates(year: number): Date[] {
  const r = ELO.fb.regression;
  return Array.from({ length: r.steps }, (_, i) => utcDay(year, r.month, 1 + i));
}

/** NFL / NBA: 7 daily steps on the 7 days before Week 1 / tip-off, 00:00 UTC (N-011). */
export function stepsBefore(seasonStart: Date, steps: number): Date[] {
  const day0 = Date.UTC(seasonStart.getUTCFullYear(), seasonStart.getUTCMonth(), seasonStart.getUTCDate());
  return Array.from({ length: steps }, (_, i) => new Date(day0 - (steps - i) * DAY_MS));
}
