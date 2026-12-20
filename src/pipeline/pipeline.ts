import type { Observation, ResultOutcome } from "../domain/types.ts";
import type { Sport } from "../spec/params.ts";
import { parseFixtureId, clubId } from "../domain/fixture-id.ts";
import { evaluateQuorum } from "../quorum/quorum.ts";
import { confirmStep, describe } from "../confirm/confirm-window.ts";
import { stateForResult } from "../match-state/match-state.ts";
import { formPrice, ScaleSchedule } from "../price/price-map.ts";
import type { RatingBook, RatingChange } from "../elo/engine.ts";
import type { PipelineStore, RatingRow } from "./store.ts";
import type { HoldRegistry, Pager } from "./holds.ts";

/**
 * results sources → quorum (2-of-3) → confirm-window (10 min) → elo-engine → price-map →
 * form_prices (B§1). Storage-agnostic; driven by observations and a periodic tick.
 */
export interface PipelineDeps {
  store: PipelineStore;
  book: RatingBook;
  holds: HoldRegistry;
  pager: Pager;
  sources: Record<Sport, readonly string[]>;
  scales: ScaleSchedule;
  /** called with every rating change applied, e.g. to queue oracle pushes */
  onRatings?: (rows: RatingRow[]) => Promise<void>;
}

/** Only club ladders get a Form Price; extra series (tennis surface ladders, "@") do not. */
export function isPriceSeries(series: string): boolean {
  return !series.includes("@");
}

export class ResultsPipeline {
  constructor(private d: PipelineDeps) {}

  /**
   * Evaluations run one at a time (the worker runs jobs side by side): the confirm tick and an
   * ingest can never apply the same result twice, and the rating book changes in order.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async observe(o: Observation, now = o.seenAt): Promise<string> {
    return this.serial(async () => {
      await this.d.store.addObservation(o);
      return this.evaluateNow(o.fixtureId, now);
    });
  }

  /** Re-evaluates one fixture; returns the action taken (for logs/tests). */
  async evaluate(fixtureId: string, now: Date): Promise<string> {
    return this.serial(() => this.evaluateNow(fixtureId, now));
  }

  private async evaluateNow(fixtureId: string, now: Date): Promise<string> {
    const fx = parseFixtureId(fixtureId);
    const clubs = [clubId(fx.sport, fx.home), clubId(fx.sport, fx.away)];
    const q = evaluateQuorum(await this.d.store.observations(fixtureId), this.d.sources[fx.sport]);
    const stored = await this.d.store.getResult(fixtureId);
    const act = confirmStep(q, stored, now);
    switch (act.kind) {
      case "hold": {
        const already = await Promise.all(clubs.map((c) => this.d.holds.isHeld(c)));
        for (const c of clubs) await this.d.holds.set({ clubId: c, fixtureId, since: now, reason: "quorum disagreement" });
        if (!already.every(Boolean))
          await this.d.pager.page(`HOLD ${fixtureId}: sources disagree`, {
            fixtureId,
            reports: q.kind === "hold" ? q.reports.map((r) => ({ source: r.source, score: `${r.homeScore}-${r.awayScore}`, status: r.status })) : [],
          });
        return "hold";
      }
      case "record": {
        // quorum reached: a HOLD for this fixture is lifted (N-009)
        for (const c of clubs) await this.d.holds.clear(c, fixtureId);
        const prevNote = stored?.note ? `${stored.note}; ` : "";
        await this.d.store.putResult({
          fixtureId,
          outcome: act.outcome,
          quorumAt: act.quorumAt,
          appliedAt: null,
          note: act.audit ? `${prevNote}${act.audit}` : (stored?.note ?? null),
        });
        await this.d.store.setFixtureStatus(fixtureId, stateForResult(act.outcome.status));
        return act.audit ? "record-correction" : "record";
      }
      case "apply":
        await this.apply(fixtureId, act.outcome, now);
        return "apply";
      default:
        return act.kind;
    }
  }

  /** Applies every result whose confirm window has elapsed. */
  async tick(now: Date): Promise<number> {
    let n = 0;
    for (const r of await this.d.store.unappliedResults()) if ((await this.evaluate(r.fixtureId, now)) === "apply") n++;
    return n;
  }

  private async apply(fixtureId: string, outcome: ResultOutcome, now: Date) {
    const fx = parseFixtureId(fixtureId);
    await this.d.book.hydrate(fixtureId);
    const changes = this.d.book.applyResult(fixtureId, outcome, now);
    const rows = this.toRows(fx.sport, changes);
    if (rows.length) await this.d.store.addRatings(rows);
    const stored = (await this.d.store.getResult(fixtureId))!;
    await this.d.store.putResult({ ...stored, appliedAt: now, note: stored.note ?? (changes.length ? null : `no rating change (${describe(outcome)})`) });
    if (rows.length && this.d.onRatings) await this.d.onRatings(rows);
  }

  toRows(sport: Sport, changes: RatingChange[]): RatingRow[] {
    return changes.map((c) => ({
      clubId: c.series,
      ts: c.ts,
      rating: c.after,
      formPrice: isPriceSeries(c.series) ? formPrice(c.after, this.d.scales.scaleAt(sport, c.ts)) : null,
      resultId: c.resultId,
    }));
  }
}
