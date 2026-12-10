import type { Fixture, Observation, ResultOutcome, MatchState } from "../domain/types.ts";

/**
 * Storage used by the results pipeline. MemoryStore for tests and replays; the Drizzle store
 * (src/pipeline/db-store.ts) persists to the B§9 tables.
 */
export interface ResultRow {
  fixtureId: string;
  outcome: ResultOutcome;
  quorumAt: Date;
  appliedAt: Date | null;
  note: string | null;
}

export interface RatingRow {
  clubId: string;
  ts: Date;
  rating: number;
  formPrice: number | null;
  resultId: string;
}

export interface PipelineStore {
  addObservation(o: Observation): Promise<void>;
  observations(fixtureId: string): Promise<Observation[]>;
  getResult(fixtureId: string): Promise<ResultRow | null>;
  putResult(r: ResultRow): Promise<void>;
  unappliedResults(): Promise<ResultRow[]>;
  getFixture(id: string): Promise<Fixture | null>;
  setFixtureStatus(id: string, s: MatchState): Promise<void>;
  addRatings(rows: RatingRow[]): Promise<void>;
}

export class MemoryStore implements PipelineStore {
  obs: Observation[] = [];
  results = new Map<string, ResultRow>();
  fixtures = new Map<string, Fixture>();
  ratings: RatingRow[] = [];

  constructor(fixtures: Fixture[] = []) {
    for (const f of fixtures) this.fixtures.set(f.id, { ...f });
  }
  async addObservation(o: Observation) {
    this.obs.push(o);
  }
  async observations(id: string) {
    return this.obs.filter((o) => o.fixtureId === id);
  }
  async getResult(id: string) {
    return this.results.get(id) ?? null;
  }
  async putResult(r: ResultRow) {
    this.results.set(r.fixtureId, { ...r });
  }
  async unappliedResults() {
    return [...this.results.values()].filter((r) => !r.appliedAt);
  }
  async getFixture(id: string) {
    return this.fixtures.get(id) ?? null;
  }
  async setFixtureStatus(id: string, s: MatchState) {
    const f = this.fixtures.get(id);
    if (f) f.status = s;
  }
  async addRatings(rows: RatingRow[]) {
    this.ratings.push(...rows);
  }
}
