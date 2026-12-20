import { and, eq, isNull } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { fixtures, ratings, resultObs, results } from "../db/schema.ts";
import type { Fixture, MatchState, Observation, ResultStatus } from "../domain/types.ts";
import type { Sport } from "../spec/params.ts";
import type { PipelineStore, RatingRow, ResultRow } from "./store.ts";

/** PipelineStore over the B§9 tables. */
export class DbStore implements PipelineStore {
  constructor(private db: Db) {}

  async addObservation(o: Observation) {
    await this.db.insert(resultObs).values({ fixtureId: o.fixtureId, source: o.source, homeScore: o.homeScore, awayScore: o.awayScore, status: o.status, seenAt: o.seenAt });
  }

  async observations(fixtureId: string): Promise<Observation[]> {
    const rows = await this.db.select().from(resultObs).where(eq(resultObs.fixtureId, fixtureId));
    return rows.map((r) => ({ fixtureId: r.fixtureId!, source: r.source!, homeScore: r.homeScore, awayScore: r.awayScore, status: r.status as ResultStatus, seenAt: r.seenAt! }));
  }

  private toRow(r: typeof results.$inferSelect): ResultRow {
    return {
      fixtureId: r.fixtureId,
      outcome: { homeScore: r.homeScore, awayScore: r.awayScore, status: r.status as ResultStatus },
      quorumAt: r.quorumAt!,
      appliedAt: r.appliedAt,
      note: r.note,
    };
  }

  async getResult(fixtureId: string) {
    const [r] = await this.db.select().from(results).where(eq(results.fixtureId, fixtureId));
    return r ? this.toRow(r) : null;
  }

  async putResult(r: ResultRow) {
    const v = { homeScore: r.outcome.homeScore, awayScore: r.outcome.awayScore, status: r.outcome.status, quorumAt: r.quorumAt, appliedAt: r.appliedAt, note: r.note };
    // N-127: the apply order, given once, when the result is applied (one applier: the worker)
    const next = sql`(select coalesce(max(${results.applySeq}), 0) + 1 from ${results})`;
    const seq = r.appliedAt ? sql`coalesce(${results.applySeq}, ${next})` : results.applySeq;
    await this.db.insert(results).values({ fixtureId: r.fixtureId, ...v, ...(r.appliedAt ? { applySeq: next } : {}) }).onConflictDoUpdate({ target: results.fixtureId, set: { ...v, applySeq: seq } });
  }

  async unappliedResults() {
    return (await this.db.select().from(results).where(isNull(results.appliedAt))).map((r) => this.toRow(r));
  }

  async getFixture(id: string): Promise<Fixture | null> {
    const [f] = await this.db.select().from(fixtures).where(eq(fixtures.id, id));
    return f ? { id: f.id, sport: f.sport as Sport, home: f.home!, away: f.away!, startTs: f.startTs!, status: f.status as MatchState } : null;
  }

  async setFixtureStatus(id: string, s: MatchState) {
    await this.db.update(fixtures).set({ status: s }).where(and(eq(fixtures.id, id)));
  }

  async addRatings(rows: RatingRow[]) {
    if (!rows.length) return;
    for (let i = 0; i < rows.length; i += 5000)
      await this.db.insert(ratings).values(
        rows.slice(i, i + 5000).map((r) => ({ clubId: r.clubId, ts: r.ts, rating: String(r.rating), formPrice: r.formPrice == null ? null : String(r.formPrice), resultId: r.resultId })),
      );
  }
}
