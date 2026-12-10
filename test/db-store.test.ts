import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { DbStore } from "../src/pipeline/db-store.ts";
import { seedFootball } from "../src/history/seed-db.ts";
import { ResultsPipeline } from "../src/pipeline/pipeline.ts";
import { MemoryHolds, MemoryPager } from "../src/pipeline/holds.ts";
import { RatingBook } from "../src/elo/engine.ts";
import { footballRule } from "../src/elo/rules/football.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";
import { fixtures } from "../src/db/schema.ts";

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try { const s = postgres(url, { max: 1, connect_timeout: 3 }); await s`select 1`; await s.end(); } catch { reachable = false; }

describe.skipIf(!reachable)("pipeline on the B§9 tables", () => {
  test("seed + live result through DbStore", async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const { sql, db } = connect(url);
    try {
      const n = await seedFootball(db);
      expect(n.fixtures).toBeGreaterThan(19000);
      const c = (await sql<{ c: number }[]>`select count(*)::int as c from clubs where active and sport = 'fb'`)[0]!.c;
      expect(c).toBe(96);
      const t1 = (await sql<{ t1: number }[]>`select count(*)::int as t1 from clubs where tier = 1 and sport = 'fb'`)[0]!.t1;
      expect(t1).toBe(7);

      const F = "fb:EPL:2027-01-02:arsenal:chelsea";
      await db.insert(fixtures).values({ id: F, sport: "fb", home: "fb:arsenal", away: "fb:chelsea", startTs: new Date("2027-01-02T15:00:00Z"), status: "live" });
      const store = new DbStore(db);
      const p = new ResultsPipeline({ store, book: new RatingBook({ fb: footballRule }), holds: new MemoryHolds(), pager: new MemoryPager(), sources: { fb: ["espn", "football-data.org", "thesportsdb"] } as never, scales: new ScaleSchedule(() => []) });
      const at = new Date("2027-01-02T17:00:00Z");
      await p.observe({ fixtureId: F, source: "espn", homeScore: 2, awayScore: 0, status: "final", seenAt: at });
      await p.observe({ fixtureId: F, source: "thesportsdb", homeScore: 2, awayScore: 0, status: "final", seenAt: at });
      expect(await p.tick(new Date(at.getTime() + 600_000))).toBe(1);
      const res = await store.getResult(F);
      expect(res!.appliedAt).not.toBeNull();
      expect((await store.getFixture(F))!.status).toBe("final");
      const k = (await sql<{ k: number }[]>`select count(*)::int as k from ratings where result_id = ${F}`)[0]!.k;
      expect(k).toBe(2);
    } finally {
      await sql.end();
    }
  }, 60_000);
});
