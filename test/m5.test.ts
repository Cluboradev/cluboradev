import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { hip3Plan, hip3Coins, nextOiCap, bookDepthUsd } from "../src/hip3/config.ts";
import { HyperliquidClient, hip3Actions, Hip3Deployer } from "../src/hl/client.ts";
import { l1TypedData } from "../src/hl/signing.ts";
import { buildPlan } from "../scripts/hip3-deploy.ts";
import { indexHyperCoreTrades, haltedClubs, HALTS } from "../src/services/hc.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { K } from "../src/indexer/elysium.ts";
import { onchainClubId, marketCatalog } from "../src/markets/catalog.ts";
import { hcPx } from "../src/oracle/hypercore.ts";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { pushes, ratings, results, resultObs } from "../src/db/schema.ts";
import { soakReport } from "../src/soak/monitor.ts";

const truth = new Map(marketCatalog().map((m) => [m.clubId, 120]));

describe("HIP-3 configuration (B§6)", () => {
  const flagships = marketCatalog().filter((m) => m.tier === 1);
  test("isolated only, 3x, $750k OI cap, funding multiplier 0.25", () => {
    const plan = hip3Plan(flagships, truth, (p) => hcPx(p));
    expect(plan).toHaveLength(14);
    for (const a of plan) expect(a).toMatchObject({ onlyIsolated: true, maxLeverage: 3, oiCapUsd: 750_000, fundingMultiplier: "0.25", oraclePx: "120" });
  });
  test("up to 15 markets; tickers kept unless two flagships collide", () => {
    expect(() => hip3Plan([...flagships, ...flagships.slice(0, 3)], truth, String)).toThrow(/up to 15/);
    const coins = hip3Coins([{ clubId: "nfl:x", sport: "nfl", name: "", ticker: "DAL", league: "", tier: 1 }, { clubId: "nba:y", sport: "nba", name: "", ticker: "DAL", league: "", tier: 1 }]);
    expect([...coins.values()]).toEqual(["DALNFL", "DALNBA"]);
  });
  test("OI cap +50%/month only with no integrity flags and depth ≥ 3× cap", () => {
    expect(nextOiCap(750_000, 0, 2_250_000)).toBe(1_125_000);
    expect(nextOiCap(750_000, 0, 2_249_999)).toBe(750_000);
    expect(nextOiCap(750_000, 1, 10_000_000)).toBe(750_000);
  });
  test("book depth within ±2% of mid", () => {
    const d = bookDepthUsd({ bids: [{ px: "100", sz: "10" }, { px: "97", sz: "100" }], asks: [{ px: "101", sz: "5" }, { px: "102", sz: "1" }] });
    expect(d).toBeCloseTo(100 * 10 + 101 * 5 + 102 * 1, 6);
  });
});

describe("HyperCore client and deploy plan", () => {
  const key = "0x8f2a55949038a9610f50fb23b5883af3b4ecb3c3bb792cbcefbd1542c692be63" as const; // test-only key
  const acct = privateKeyToAccount(key);
  test("exchange body is a phantom-agent signature by the deployer", async () => {
    let body: any;
    const fetcher = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ status: "ok", response: { type: "default" } }));
    }) as unknown as typeof fetch;
    const c = new HyperliquidClient("https://api.hyperliquid-testnet.xyz", acct, fetcher, () => 42);
    await new Hip3Deployer(c, "clb").setOracle({ LIV: "101", ARS: "99.5" }, { LIV: "101", ARS: "99.5" });
    expect(body.action.setOracle.oraclePxs).toEqual([["clb:ARS", "99.5"], ["clb:LIV", "101"]]);
    expect(body.nonce).toBe(42);
    const sig = `${body.signature.r}${body.signature.s.slice(2)}${body.signature.v.toString(16)}` as `0x${string}`;
    const td = l1TypedData(body.action, 42, false);
    expect(await recoverTypedDataAddress({ ...(td as any), signature: sig })).toBe(acct.address);
  });
  test("no signer → nothing is sent", async () => {
    await expect(new HyperliquidClient("https://api.hyperliquid-testnet.xyz").exchange({ type: "x" })).rejects.toThrow(/no HyperCore signer/);
  });
  test("route sub (a): the dex owner signs one setSubDeployers adding us for the five actions we need", () => {
    const p = buildPlan({ route: "sub", dex: "xyz", updater: acct.address, truePx: truth });
    expect(p.ownerMustSign).toHaveLength(1);
    const g = (p.ownerMustSign[0] as any).setSubDeployers;
    expect(g.dex).toBe("xyz");
    expect(g.subDeployers.map((x: any) => x.variant)).toEqual(["registerAsset", "setOracle", "setOpenInterestCaps", "setFundingMultipliers", "haltTrading"]);
    expect(g.subDeployers.every((x: any) => x.user === acct.address.toLowerCase() && x.allowed === true)).toBe(true);
  });
  test("then we list the 15 on that dex (no schema: the dex exists), funding multipliers 0.25, OI caps $750k", () => {
    const p = buildPlan({ route: "sub", dex: "xyz", updater: acct.address, truePx: truth, assetsOnDex: 2 });
    const reg = p.weSend.filter((a: any) => a.registerAsset) as any[];
    expect(reg).toHaveLength(15);
    expect(reg.every((a) => a.registerAsset.dex === "xyz" && a.registerAsset.schema === null && a.registerAsset.assetRequest.onlyIsolated === true && a.registerAsset.assetRequest.marginTableId === 3)).toBe(true);
    expect((p.weSend[15] as any).setFundingMultipliers.every((x: any) => x[1] === "0.25")).toBe(true);
    expect((p.weSend[16] as any).setOpenInterestCaps.every((x: any) => x[1] === 750_000)).toBe(true);
    expect(p.listings).toMatchObject({ free: 1, auction: 14 });
    expect(() => buildPlan({ route: "sub", dex: "Clb1", updater: acct.address, truePx: truth })).toThrow(/2-4 lowercase/);
  });
  test("route launch (b): Kinetiq Launch steps (1,000 HYPE bond, 500K HYPE pool before fund()), then the same grants", () => {
    const p = buildPlan({ route: "launch", dex: "clb", updater: acct.address, truePx: truth });
    expect(p.steps.join(" ")).toContain("1,000 HYPE");
    expect(p.steps.join(" ")).toContain("500,000 HYPE");
    expect(p.steps.join(" ")).toContain("fund()");
    expect((p.ownerMustSign[0] as any).setSubDeployers.subDeployers).toHaveLength(5);
    expect(p.weSend.filter((a: any) => a.registerAsset)).toHaveLength(15);
  });
  test("haltTrading action shape", () => {
    expect(hip3Actions.haltTrading("clb", "ARS", true)).toEqual({ type: "perpDeploy", haltTrading: { coin: "clb:ARS", isHalted: true } });
  });
});

describe("HyperCore indexer and halts", () => {
  test("public trades feed 30-day volume and the supporter board, once each", async () => {
    const kv = new MemoryKV();
    const trades = [{ coin: "clb:ARS", px: "100", sz: "2", time: 1_800_000_000_000, users: ["0xBuyer", "0xSeller"] as [string, string], side: "B" }];
    const client = { recentTrades: async () => trades } as unknown as HyperliquidClient;
    const assets = new Map([["fb:arsenal", "ARS"]]);
    expect(await indexHyperCoreTrades(kv, client, "clb", assets)).toBe(1);
    expect(await indexHyperCoreTrades(kv, client, "clb", assets)).toBe(0);
    const day = new Date(1_800_000_000_000).toISOString().slice(0, 10);
    expect(await kv.zrevrange(K.volume(onchainClubId("fb:arsenal"), day), 0, 0)).toEqual([["notional", 200]]);
    await kv.hset(HALTS, "fb:arsenal", "{}");
    expect(await haltedClubs(kv)).toEqual(new Set(["fb:arsenal"]));
  });
});

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try {
  const s = postgres(url, { max: 1, connect_timeout: 3 });
  await s`select 1`;
  await s.end();
} catch {
  reachable = false;
}

describe.skipIf(!reachable)("14-day soak monitor", () => {
  const { sql, db } = connect(url);
  const t0 = new Date("2027-03-01T15:00:00Z");
  const at = (min: number) => new Date(t0.getTime() + min * 60_000);
  beforeAll(async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const F = "fb:EPL:2027-03-01:arsenal:chelsea";
    for (const s of ["espn", "thesportsdb", "football-data.org"]) await db.insert(resultObs).values({ fixtureId: F, source: s, homeScore: 1, awayScore: 0, status: "final", seenAt: at(0) });
    await db.insert(results).values({ fixtureId: F, homeScore: 1, awayScore: 0, status: "final", quorumAt: at(1), appliedAt: at(11), note: null });
    await db.insert(ratings).values({ clubId: "fb:arsenal", ts: at(11), rating: "1520", formPrice: "130", resultId: F });
    // hc pushes: 100 → clamp path to 130 every 3 s
    const path = [100, 115, 130, 130];
    for (let i = 0; i < path.length; i++) await db.insert(pushes).values({ ts: new Date(at(11).getTime() + i * 3000), venue: "hc", clubId: "fb:arsenal", px: String(path[i]), status: "sent" });
  }, 30_000); // dropping the schema and running every migration can take more than the 5 s default
  afterAll(async () => sql.end());

  test("clean run passes both day-14 criteria", async () => {
    const r = await soakReport(db, at(-60), at(60));
    expect(r.pass).toEqual({ zeroWrongUpdates: true, allWithin15min: true });
    expect(r.latency.maxMs).toBe(11 * 60_000);
    expect(r.hcCadence).toMatchObject({ pushes: 4, gapsOver6s: 0 });
    expect(r.sources.espn).toEqual({ reports: 1, dissents: 0 });
  });

  test("a late result, a non-official correction and an off-path push fail it", async () => {
    const G = "fb:EPL:2027-03-01:liverpool:everton";
    await db.insert(resultObs).values({ fixtureId: G, source: "espn", homeScore: 2, awayScore: 2, status: "final", seenAt: at(0) });
    await db.insert(results).values({ fixtureId: G, homeScore: 2, awayScore: 1, status: "final", quorumAt: at(10), appliedAt: at(20), note: "official change: was 2-2 final, now 2-1 final" });
    await db.insert(pushes).values({ ts: new Date(at(11).getTime() + 30_000), venue: "hc", clubId: "fb:arsenal", px: "90", status: "sent" });
    const r = await soakReport(db, at(-60), at(60));
    expect(r.pass).toEqual({ zeroWrongUpdates: false, allWithin15min: false });
    expect(r.wrongUpdates.corrections.map((c) => c.fixtureId)).toEqual([G]);
    expect(r.wrongUpdates.pushPathViolations).toBe(1);
    expect(r.latency.over15min.map((l) => l.fixtureId)).toEqual([G]);
    expect(r.hcCadence.gapsOver6s).toBe(1);
  });
});
