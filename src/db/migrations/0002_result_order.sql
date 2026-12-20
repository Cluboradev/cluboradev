-- N-127: the order results were applied in, so every replay can be recomputed exactly (B§12).
-- Additive only: one nullable column on results; backfilled by scripts/backfill-apply-seq.ts.
ALTER TABLE "results" ADD COLUMN IF NOT EXISTS "apply_seq" bigint;
