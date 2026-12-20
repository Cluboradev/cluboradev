import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { ALL_TABLES } from "../src/db/schema.ts";
import { runMigrations } from "../src/db/migrate.ts";

/** B§9: tables and columns must match the spec DDL exactly. */
// the spec stays in the private repo (publish-exclude.txt); the public copy skips the DDL comparison
const specFile = Bun.file(new URL("../docs/spec/Clubora_Backend.md", import.meta.url));
const HAVE_SPEC = await specFile.exists();
const spec = HAVE_SPEC ? await specFile.text() : "";
const ddl = spec.slice(spec.indexOf("## 9. Tables"), spec.indexOf("## 10. API"));
const PG: Record<string, string> = { text: "text", int: "integer", bool: "boolean", timestamptz: "timestamp with time zone", numeric: "numeric" };

interface SpecCol { name: string; type: string; pk: boolean }
const specTables = new Map<string, SpecCol[]>();
for (const m of ddl.matchAll(/create table (\w+) \((.*)\);/g)) {
  specTables.set(m[1]!, m[2]!.split(",").map((c) => {
    const [name, type, ...rest] = c.trim().split(/\s+/);
    return { name: name!, type: PG[type!]!, pk: rest.join(" ") === "primary key" };
  }));
}

/**
 * Additive columns the owner approved on top of the spec DDL, each with its note. Only these may be
 * added, only after the spec's columns, and never a new table.
 */
const ADDITIVE: Record<string, SpecCol[]> = {
  results: [{ name: "apply_seq", type: "bigint", pk: false }], // N-127 (owner, 2026-12-12): apply order, for exact replays
};
const withAdditive = (t: string) => [...specTables.get(t)!, ...(ADDITIVE[t] ?? [])];

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try {
  const s = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });
  await s`select 1`;
  await s.end();
} catch {
  reachable = false;
  console.warn(`[schema.test] ${url} unreachable: migration test skipped`);
}

describe("B§9 schema", () => {
  test.skipIf(!HAVE_SPEC)("spec lists exactly the seven tables", () => {
    expect([...specTables.keys()].sort()).toEqual(["clubs", "fixtures", "promotions", "pushes", "ratings", "result_obs", "results"]);
  });

  test.skipIf(!HAVE_SPEC)("Drizzle schema matches the spec DDL column for column, plus only the approved additive columns", () => {
    expect(Object.keys(ALL_TABLES).sort()).toEqual([...specTables.keys()].sort());
    for (const [name, table] of Object.entries(ALL_TABLES)) {
      const cfg = getTableConfig(table);
      expect(cfg.name).toBe(name);
      const cols = cfg.columns.map((c) => ({ name: c.name, type: c.getSQLType(), pk: c.primary }));
      expect(cols).toEqual(withAdditive(name));
    }
  });

  test.skipIf(!reachable || !HAVE_SPEC)("migrations create the spec tables in Postgres", async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const s = postgres(url, { max: 1, onnotice: () => {} });
    const rows = await s<{ table_name: string; column_name: string; data_type: string }[]>`
      select table_name, column_name, data_type from information_schema.columns
      where table_schema = 'public' order by table_name, ordinal_position`;
    await s.end();
    for (const t of specTables.keys()) {
      const got = rows.filter((r) => r.table_name === t).map((r) => ({ name: r.column_name, type: r.data_type }));
      expect(got).toEqual(withAdditive(t).map((c) => ({ name: c.name, type: c.type })));
    }
  });
});
