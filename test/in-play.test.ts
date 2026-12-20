import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { DeskReader, type DeskDeps } from "../src/api/desk.ts";
import { missingResults } from "../src/services/match-state.ts";

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try { const s = postgres(url, { max: 1, connect_timeout: 3 }); await s`select 1`; await s.end(); } catch { reachable = false; }

// 46630, 2026-12-19: 92 single-source fixtures left "live" for days filled the whole results list
// (live first, 60 rows), so no finished result showed. Live now means in play.
describe.skipIf(!reachable)("fixtures in play", () => {
  test("a game is live for a day after kickoff (test cricket six); older ones wait for sources", async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const { sql, db } = connect(url);
    try {
      const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
      const rows = [
        ["ten:atp:a:b", "ten", ago(2), "live"],
        ["ten:atp:c:d", "ten", ago(240), "live"],
        ["cri:intl-test:e:f", "cri", ago(72), "live"],
        ["fb:epl:g:h", "fb", ago(30), "final"],
      ] as const;
      for (const [id, sport, at, status] of rows) await sql`insert into fixtures (id, sport, home, away, start_ts, status) values (${id}, ${sport}, ${id + ":h"}, ${id + ":a"}, ${at}, ${status})`;
      await sql`insert into results (fixture_id, home_score, away_score, status, quorum_at, applied_at, apply_seq) values ('fb:epl:g:h', 2, 1, 'final', ${ago(28)}, ${ago(28)}, 1)`;
      const desk = new DeskReader({ db, kv: new MemoryKV() } as unknown as DeskDeps);
      (desk as unknown as { board: () => Promise<unknown[]> }).board = async () => [];
      const got = await desk.results();
      expect(got.map((r) => `${r.fixtureId} ${r.state}`)).toEqual(["ten:atp:a:b live", "cri:intl-test:e:f live", "fb:epl:g:h applied"]);
      // results-missing: only the tennis game 10 days past kickoff with no result (the test is still in play,
      // the league game has its result)
      expect((await missingResults(db)).map((m) => m.id)).toEqual(["ten:atp:c:d"]);
    } finally {
      await sql.end();
    }
  });
});
