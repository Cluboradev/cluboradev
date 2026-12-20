import { pgTable, text, integer, boolean, timestamp, numeric, bigint, index } from "drizzle-orm/pg-core";

/**
 * B§9 tables, exactly as specified. Tables without a primary key in the spec have none here.
 * Timescale hypertables for result_obs, ratings, pushes: see migrations/0001_timescale.sql (N-016).
 */

// create table clubs (id text primary key, sport text, name text, ticker text, league text, tier int, hc_asset text, active bool);
export const clubs = pgTable("clubs", {
  id: text("id").primaryKey(),
  sport: text("sport"),
  name: text("name"),
  ticker: text("ticker"),
  league: text("league"),
  tier: integer("tier"),
  hcAsset: text("hc_asset"),
  active: boolean("active"),
});

// create table fixtures (id text primary key, sport text, home text, away text, start_ts timestamptz, status text);
export const fixtures = pgTable("fixtures", {
  id: text("id").primaryKey(),
  sport: text("sport"),
  home: text("home"),
  away: text("away"),
  startTs: timestamp("start_ts", { withTimezone: true }),
  status: text("status"),
});

// create table result_obs (fixture_id text, source text, home_score int, away_score int, status text, seen_at timestamptz);
export const resultObs = pgTable("result_obs", {
  fixtureId: text("fixture_id"),
  source: text("source"),
  homeScore: integer("home_score"),
  awayScore: integer("away_score"),
  status: text("status"),
  seenAt: timestamp("seen_at", { withTimezone: true }),
});

// create table results (fixture_id text primary key, home_score int, away_score int, status text, quorum_at timestamptz, applied_at timestamptz, note text);
export const results = pgTable("results", {
  fixtureId: text("fixture_id").primaryKey(),
  homeScore: integer("home_score"),
  awayScore: integer("away_score"),
  status: text("status"),
  quorumAt: timestamp("quorum_at", { withTimezone: true }),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  note: text("note"),
  // N-127 (owner, 2026-12-12): additive column, the order results were applied in, so replays of
  // results with the same applied_at are exact (B§12 recompute). Set when a result is applied.
  applySeq: bigint("apply_seq", { mode: "number" }),
});

// create table ratings (club_id text, ts timestamptz, rating numeric, form_price numeric, result_id text);
export const ratings = pgTable("ratings", {
  clubId: text("club_id"),
  ts: timestamp("ts", { withTimezone: true }),
  rating: numeric("rating"),
  formPrice: numeric("form_price"),
  resultId: text("result_id"),
}, (t) => [index("ratings_club_ts_idx").on(t.clubId, t.ts.desc())]);

// create table pushes (ts timestamptz, venue text, club_id text, px numeric, status text);
export const pushes = pgTable("pushes", {
  ts: timestamp("ts", { withTimezone: true }),
  venue: text("venue"),
  clubId: text("club_id"),
  px: numeric("px"),
  status: text("status"),
});

// create table promotions (month text, club_id text, volume_30d numeric, vote_pct numeric, auction_px_hype numeric);
export const promotions = pgTable("promotions", {
  month: text("month"),
  clubId: text("club_id"),
  volume30d: numeric("volume_30d"),
  votePct: numeric("vote_pct"),
  auctionPxHype: numeric("auction_px_hype"),
});

export const ALL_TABLES = { clubs, fixtures, result_obs: resultObs, results, ratings, pushes, promotions };
