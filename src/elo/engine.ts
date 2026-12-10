import { ELO, type Sport } from "../spec/params.ts";
import type { ResultOutcome } from "../domain/types.ts";
import { parseFixtureId, clubId, type FixtureKey } from "../domain/fixture-id.ts";
import { regressionStepDelta, type RegressionRule } from "./regression.ts";

/** Rating series ids are club ids; sports may add extra series (e.g. tennis surface ladders). */
export type Snapshot = Record<string, number>;

export interface SportRule {
  sport: Sport;
  /** pre-match values the rule needs (ratings, match counts), read from the book */
  snapshot(book: RatingBook, fx: FixtureKey, homeId: string, awayId: string): Snapshot;
  /** rating deltas by series id, or null when the result causes no change (B§3 status rules) */
  delta(snap: Snapshot, fx: FixtureKey, homeId: string, awayId: string, r: ResultOutcome): Record<string, number> | null;
  /** series that count a rated match (for career-match counts) */
  countedSeries?(homeId: string, awayId: string): string[];
}

export interface RatingChange {
  series: string;
  before: number;
  after: number;
  resultId: string;
  ts: Date;
}

interface AppliedEntry {
  snap: Snapshot;
  total: Record<string, number>;
  counted: boolean;
  corrections: number;
}

export class RatingBook {
  private ratings = new Map<string, number>();
  private matches = new Map<string, number>();
  private applied = new Map<string, AppliedEntry>();

  constructor(private rules: Partial<Record<Sport, SportRule>>, readonly initial = ELO.initialRating) {}

  get(series: string): number {
    return this.ratings.get(series) ?? this.initial;
  }
  has(series: string): boolean {
    return this.ratings.has(series);
  }
  set(series: string, r: number): void {
    this.ratings.set(series, r);
  }
  matchCount(series: string): number {
    return this.matches.get(series) ?? 0;
  }
  setMatchCount(series: string, n: number): void {
    this.matches.set(series, n);
  }

  /**
   * Loads, after a restart, what a fixture already applied: per series the rating before the
   * fixture, the total applied by it and its corrections, and rated-match counts before it.
   */
  snapshotLoader?: (fixtureId: string) => Promise<{ club_id: string; before: string | null; total: string | number; n: number; corrections: number }[]>;

  async hydrate(fixtureId: string): Promise<void> {
    if (this.applied.has(fixtureId) || !this.snapshotLoader) return;
    const rows = await this.snapshotLoader(fixtureId);
    if (!rows.length) return;
    const fx = parseFixtureId(fixtureId);
    const rule = this.rules[fx.sport];
    if (!rule) return;
    const m = new Map(rows.map((r) => [r.club_id, r]));
    const view = {
      get: (sr: string) => (m.get(sr)?.before != null ? Number(m.get(sr)!.before) : this.initial),
      matchCount: (sr: string) => m.get(sr)?.n ?? 0,
    } as unknown as RatingBook;
    const snap = rule.snapshot(view, fx, clubId(fx.sport, fx.home), clubId(fx.sport, fx.away));
    const total = Object.fromEntries(rows.map((r) => [r.club_id, Number(r.total)]));
    this.applied.set(fixtureId, { snap, total, counted: true, corrections: Math.max(0, ...rows.map((r) => r.corrections)) });
  }
  all(): Map<string, number> {
    return new Map(this.ratings);
  }
  ensure(series: string): void {
    if (!this.ratings.has(series)) this.ratings.set(series, this.initial);
  }
  wasApplied(fixtureId: string): boolean {
    return this.applied.has(fixtureId);
  }

  /**
   * Applies a confirmed result. A second application for the same fixture is an official
   * change (B§3): the correction is the delta the new outcome gives at the stored pre-match
   * snapshot, minus what was already applied (N-013).
   */
  applyResult(fixtureId: string, r: ResultOutcome, ts: Date): RatingChange[] {
    const fx = parseFixtureId(fixtureId);
    const rule = this.rules[fx.sport];
    if (!rule) throw new Error(`no rule for sport ${fx.sport}`);
    const homeId = clubId(fx.sport, fx.home);
    const awayId = clubId(fx.sport, fx.away);
    this.ensure(homeId);
    this.ensure(awayId);

    const prev = this.applied.get(fixtureId);
    const snap = prev?.snap ?? rule.snapshot(this, fx, homeId, awayId);
    const raw = rule.delta(snap, fx, homeId, awayId, r);
    const d = raw ?? {};
    const counted = raw !== null;
    const resultId = prev ? `${fixtureId}#c${prev.corrections + 1}` : fixtureId;

    const changes: RatingChange[] = [];
    const keys = new Set([...Object.keys(d), ...Object.keys(prev?.total ?? {})]);
    for (const k of keys) {
      const step = (d[k] ?? 0) - (prev?.total[k] ?? 0);
      if (step === 0 && prev) continue;
      const before = this.get(k);
      const after = before + step;
      this.ratings.set(k, after);
      changes.push({ series: k, before, after, resultId, ts });
    }
    const series = rule.countedSeries?.(homeId, awayId) ?? [homeId, awayId];
    const wasCounted = prev?.counted ?? false;
    if (counted !== wasCounted) for (const s of series) this.matches.set(s, this.matchCount(s) + (counted ? 1 : -1));
    // a result with no change and no prior application leaves no trace, so a later replay or
    // award is a first application (B§3 "no change until the match is replayed or awarded")
    if (prev || counted) this.applied.set(fixtureId, { snap, total: d, counted, corrections: prev ? prev.corrections + 1 : 0 });
    return changes;
  }

  /**
   * Off-season regression (B§4): every series selected moves by a fixed step computed from its
   * rating at the first step of the plan (N-011).
   */
  regressionPlan(select: (series: string) => boolean, rule: RegressionRule): Map<string, number> {
    const plan = new Map<string, number>();
    for (const [s, r] of this.ratings) if (select(s)) plan.set(s, regressionStepDelta(r, rule));
    return plan;
  }

  applyRegressionStep(plan: Map<string, number>, resultId: string, ts: Date): RatingChange[] {
    const out: RatingChange[] = [];
    for (const [s, step] of plan) {
      const before = this.get(s);
      this.ratings.set(s, before + step);
      out.push({ series: s, before, after: before + step, resultId, ts });
    }
    return out;
  }
}
