import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { restoreBook } from "../src/services/runtime.ts";
import { ApiData } from "../src/api/data.ts";

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try { const s = postgres(url, { max: 1, connect_timeout: 3 }); await s`select 1`; await s.end(); } catch { reachable = false; }

// Two results of one club applied in the same worker pass have the same timestamp (seen on 46630 after the
// results catch-up). The later one by apply order is the club's current rating, on restart and in the API.
describe.skipIf(!reachable)("ratings with the same timestamp", () => {
  test("the apply order breaks the tie", async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const { sql, db } = connect(url);
    try {
      const at = "2026-12-17T22:56:16.947Z";
      // inserted in apply order, as the pipeline writes them
      for (const [id, seq, rating, price] of [["nba:reg:2026-12-12:76ers:magic", 1, 1500, 106.8], ["nba:reg:2026-12-14:magic:76ers", 2, 1480, 103.27]] as const) {
        await sql`insert into results (fixture_id, home_score, away_score, status, applied_at, apply_seq) values (${id}, 1, 0, 'final', ${at}, ${seq})`;
        await sql`insert into ratings (club_id, ts, rating, form_price, result_id) values ('nba:76ers', ${at}, ${rating}, ${price}, ${id})`;
      }
      const book = await restoreBook(db);
      expect(book.get("nba:76ers")).toBe(1480);
      const h = await new ApiData(db, {} as never).history("nba:76ers");
      expect((await new ApiData(db, {} as never).truePrices()).get("nba:76ers")).toBe(103.27);
      expect((await new ApiData(db, {} as never).latestRatings(["nba:76ers"])).get("nba:76ers")?.rating).toBe(1480);
      expect(h.map((r) => r.resultId)).toEqual(["nba:reg:2026-12-12:76ers:magic", "nba:reg:2026-12-14:magic:76ers"]);
    } finally {
      await sql.end();
    }
  });
});
