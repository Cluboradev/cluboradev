-- The board and the club pages read each club's newest ratings; without an index every read sorted the
-- whole table (1.2 s at 308k rows on 46630, growing with every result). Additive only.
CREATE INDEX IF NOT EXISTS "ratings_club_ts_idx" ON "ratings" ("club_id", "ts" DESC);
