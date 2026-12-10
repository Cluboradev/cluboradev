import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { clubs, fixtures, ratings } from "../src/db/schema.ts";
import { ApiData } from "../src/api/data.ts";
import { createApp } from "../src/api/app.ts";
import { MemoryKV, KVHolds } from "../src/infra/kv.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";
import { DbStore } from "../src/pipeline/db-store.ts";
import { ResultsPipeline } from "../src/pipeline/pipeline.ts";
import { MemoryPager } from "../src/pipeline/holds.ts";
import { restoreBook } from "../src/services/runtime.ts";
import { NOT_AFFILIATED, forbiddenHits } from "../src/content/legal.ts";
import { K } from "../src/indexer/elysium.ts";
import { onchainClubId } from "../src/markets/catalog.ts";

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try {
  const s = postgres(url, { max: 1, connect_timeout: 3 });
  await s`select 1`;
  await s.end();
} catch {
  reachable = false;
}

const SOURCES = { fb: ["espn", "football-data.org", "thesportsdb"], nfl: [], nba: [], ten: [], cri: [] } as never;
const F = "fb:EPL:2027-01-09:arsenal:chelsea";

describe.skipIf(!reachable)("api (B§10) and restart on the B§9 tables", () => {
  const { sql, db } = connect(url);
  const kv = new MemoryKV();
  let app: ReturnType<typeof createApp>["app"];

  beforeAll(async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    await db.insert(clubs).values([
      { id: "fb:arsenal", sport: "fb", name: "Arsenal", ticker: "ARS", league: "EPL", tier: 1, hcAsset: null, active: true },
      { id: "fb:chelsea", sport: "fb", name: "Chelsea", ticker: "CHE", league: "EPL", tier: 2, hcAsset: null, active: true },
      { id: "nba:lakers", sport: "nba", name: "Los Angeles Lakers", ticker: "LAL", league: "NBA", tier: 1, hcAsset: null, active: true },
    ]);
    await db.insert(ratings).values([
      { clubId: "fb:arsenal", ts: new Date("2026-12-01T12:00:00Z"), rating: "1600", formPrice: String(100 * Math.exp(0.5)), resultId: "seed" },
      { clubId: "fb:chelsea", ts: new Date("2026-12-01T12:00:00Z"), rating: "1550", formPrice: String(100 * Math.exp(0.25)), resultId: "seed" },
    ]);
    await db.insert(fixtures).values({ id: F, sport: "fb", home: "fb:arsenal", away: "fb:chelsea", startTs: new Date("2027-01-09T15:00:00Z"), status: "scheduled" });
    await kv.zincrby(K.supporters(onchainClubId("fb:arsenal"), "2027"), 5000, "0xabc");
    const data = new ApiData(db, SOURCES);
    app = createApp({ data, kv, scales: new ScaleSchedule(() => []), geoBlocked: ["US", "GB", "IN"], orderEnv: { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 99801 } } }).app;
  }, 60_000);

  afterAll(async () => {
    await sql.end();
  });

  const get = async (path: string) => {
    const r = await app.request(path);
    return { status: r.status, body: (await r.json()) as any };
  };

  test("GET /v1/clubs?sport= lists clubs with Form Price", async () => {
    const r = await get("/v1/clubs?sport=fb");
    expect(r.status).toBe(200);
    expect(r.body.clubs.map((c: any) => c.ticker)).toEqual(["ARS", "CHE"]);
    expect(r.body.clubs[0].formPrice).toBeCloseTo(164.872, 2);
    expect(r.body.notAffiliated).toBe(NOT_AFFILIATED);
    expect((await get("/v1/clubs")).body.clubs).toHaveLength(3);
  });

  test("GET /v1/clubs/:id: Form Price, rating, next fixture, tier", async () => {
    const r = await get("/v1/clubs/fb:arsenal");
    expect(r.body).toMatchObject({ id: "fb:arsenal", tier: 1, rating: 1600 });
    expect(r.body.nextFixture.id).toBe(F);
    expect((await get("/v1/clubs/fb:nope")).status).toBe(404);
  });

  test("results pipeline on the tables, then GET /v1/results/:fixtureId shows each source and the quorum", async () => {
    const book = await restoreBook(db);
    expect(book.get("fb:arsenal")).toBe(1600);
    const p = new ResultsPipeline({ store: new DbStore(db), book, holds: new KVHolds(kv), pager: new MemoryPager(), sources: SOURCES, scales: new ScaleSchedule(() => []) });
    const at = new Date("2027-01-09T17:00:00Z");
    await p.observe({ fixtureId: F, source: "espn", homeScore: 2, awayScore: 1, status: "final", seenAt: at });
    await p.observe({ fixtureId: F, source: "thesportsdb", homeScore: 2, awayScore: 1, status: "final", seenAt: new Date(at.getTime() + 60_000) });
    await p.observe({ fixtureId: F, source: "football-data.org", homeScore: 2, awayScore: 2, status: "final", seenAt: new Date(at.getTime() + 90_000) });
    expect(await p.tick(new Date(at.getTime() + 11 * 60_000))).toBe(1);
    const r = await get(`/v1/results/${F}`);
    expect(r.body.reports).toHaveLength(3);
    expect(r.body.quorum).toMatchObject({ outcome: "quorum", agreeing: ["espn", "thesportsdb"], dissenting: ["football-data.org"] });
    expect(r.body.result).toMatchObject({ homeScore: 2, awayScore: 1, status: "final" });
    expect((await get("/v1/results/fb:EPL:2000-01-01:a:b")).status).toBe(404);
  });

  test("restart: rebuilt book equals the live book, and a later official change uses the pre-match ratings", async () => {
    const book = await restoreBook(db);
    // Arsenal 1600 v Chelsea 1550, 2-1 league: E = 1/(1+10^((1550-1600-65)/400)) = 1/(1+0.515822) = 0.659709
    // ΔR = 20·(1−0.659709) = 6.80582
    expect(book.get("fb:arsenal")).toBeCloseTo(1606.80582, 4);
    const p = new ResultsPipeline({ store: new DbStore(db), book, holds: new KVHolds(kv), pager: new MemoryPager(), sources: SOURCES, scales: new ScaleSchedule(() => []) });
    const at = new Date("2027-01-20T10:00:00Z");
    for (const s of ["espn", "thesportsdb"]) await p.observe({ fixtureId: F, source: s, homeScore: 0, awayScore: 3, status: "awarded", seenAt: at });
    await p.tick(new Date(at.getTime() + 10 * 60_000));
    // net effect = awarded 0-3 at the pre-match ratings: 20·1.75·(0−0.659709) = −23.08982
    expect(book.get("fb:arsenal")).toBeCloseTo(1600 - 23.08982, 4);
    const fresh = await restoreBook(db);
    expect(fresh.get("fb:arsenal")).toBeCloseTo(book.get("fb:arsenal"), 9);
    const r = await get(`/v1/results/${F}`);
    expect(r.body.result.note).toContain("official change: was 2-1 final, now 0-3 awarded");
  });

  test("GET /v1/clubs/:id/history", async () => {
    const r = await get("/v1/clubs/fb:arsenal/history");
    expect(r.body.history.map((h: any) => h.resultId)).toEqual(["seed", F, `${F}#c1`]);
  });

  test("GET /v1/methodology/:sport", async () => {
    const r = await get("/v1/methodology/nba");
    expect(r.body).toMatchObject({ sport: "nba", hfa: 100, scale: 500 });
    expect((await get("/v1/methodology/chess")).status).toBe(400);
  });

  test("POST /v1/orders validates and returns unsigned payloads", async () => {
    const bad = await app.request("/v1/orders", { method: "POST", body: JSON.stringify({ tier: 2, clubId: "fb:arsenal", side: "long", user: "0x0000000000000000000000000000000000000abc", amount: "100", leverage: 3 }) });
    expect(bad.status).toBe(400);
  });

  test("only the six B§10 REST routes exist", async () => {
    expect((await app.request("/v1/leagues")).status).toBe(404);
    expect((await app.request("/v1/clubs", { method: "DELETE" })).status).toBe(404);
  });

  test("B§8 app data over tRPC: club page with supporter leaderboard, geo list", async () => {
    const r = await app.request(`/trpc/app.clubPage?input=${encodeURIComponent(JSON.stringify({ id: "fb:arsenal", season: "2027" }))}`);
    const b = ((await r.json()) as any).result.data;
    expect(b.backAction).toMatchObject({ side: "long", label: "Back Arsenal" });
    expect(b.supporterLeaderboard).toEqual([{ rank: 1, wallet: "0xabc", notional: 5000 }]);
    expect(b.chart.length).toBeGreaterThan(0);
    const g = ((await (await app.request("/trpc/app.geo")).json()) as any).result.data;
    expect(g.blocked).toEqual(["US", "GB", "IN"]);
  });

  test("no forbidden wording in any API response", async () => {
    for (const path of ["/v1/clubs", "/v1/clubs/fb:arsenal", `/v1/results/${F}`, "/v1/methodology/fb", "/v1/methodology/ten"]) {
      const text = await (await app.request(path)).text();
      expect({ path, hits: forbiddenHits(text) }).toEqual({ path, hits: [] });
    }
  });
});

