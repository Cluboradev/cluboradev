-- Timescale hypertables for the time-series tables of B§9 (SPEC_NOTES N-016).
-- Skipped with a notice where the timescaledb extension is not installed (plain Postgres in CI).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb;
    PERFORM create_hypertable('result_obs', 'seen_at', if_not_exists => TRUE, migrate_data => TRUE);
    PERFORM create_hypertable('ratings', 'ts', if_not_exists => TRUE, migrate_data => TRUE);
    PERFORM create_hypertable('pushes', 'ts', if_not_exists => TRUE, migrate_data => TRUE);
  ELSE
    RAISE NOTICE 'timescaledb not available: result_obs, ratings, pushes stay plain tables';
  END IF;
END $$;
