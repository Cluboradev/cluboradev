import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { runMigrations } from "../src/db/migrate.ts";
import { buildRuntime } from "../src/services/worker.ts";
import { loadConfig } from "../src/config/index.ts";
import { fixtures } from "../src/db/schema.ts";
import { kickoffTick } from "../src/services/match-state.ts";

/** Worker runtime wiring against Postgres and a local Redis (no network sources are called). */
const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
const PORT = 16_380;
const bin = Bun.which("redis-server") ?? `${process.env.HOME}/.local/bin/redis-server`;
let ok = (await Bun.file(bin).exists());
try {
  const s = postgres(url, { max: 1, connect_timeout: 3 });
  await s`select 1`;
  await s.end();
} catch {
  ok = false;
}
let proc: ReturnType<typeof Bun.spawn> | undefined;

describe.skipIf(!ok)("worker runtime", () => {
  beforeAll(async () => {
    proc = Bun.spawn([bin, "--port", String(PORT), "--save", "", "--appendonly", "no"], { stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 50; i++) {
      try {
        (await Bun.connect({ hostname: "127.0.0.1", port: PORT, socket: { data() {} } })).end();
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    await runMigrations(url);
  });
  afterAll(() => proc?.kill());

  test("builds from the tables, moves kicked-off fixtures to live, runs the confirm tick", async () => {
    const rt = await buildRuntime(loadConfig({ DATABASE_URL: url, REDIS_URL: `redis://127.0.0.1:${PORT}` }));
    try {
      const id = "nba:reg:2027-01-05:lakers:celtics";
      await rt.db.insert(fixtures).values({ id, sport: "nba", home: "nba:lakers", away: "nba:celtics", startTs: new Date("2027-01-06T03:30:00Z"), status: "scheduled" }).onConflictDoNothing();
      expect(await kickoffTick(rt.db, new Date("2027-01-06T03:31:00Z"))).toBeGreaterThanOrEqual(1);
      expect(await rt.pipeline.tick(new Date())).toBeGreaterThanOrEqual(0);
      expect(rt.cfg.DRY_RUN).toBe("1");
    } finally {
      await rt.close();
    }
  }, 60_000);
});
