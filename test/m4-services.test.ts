import { describe, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { Publisher, type PushRecord } from "../src/oracle/publisher.ts";
import { HyperCoreOracleClient, HaltGuard, hcPx, type HyperCoreDeployer } from "../src/oracle/hypercore.ts";
import { buildOrder, OrderError } from "../src/orders/build.ts";
import { l1TypedData, actionHash } from "../src/hl/signing.ts";
import { ingestReports, type IngestStats } from "../src/services/ingest.ts";
import { regressionTick, regressionDatesFor } from "../src/services/regression.ts";
import { parseLiveEvents } from "../src/services/match-state.ts";
import { MemoryKV, KVHolds } from "../src/infra/kv.ts";
import { ResultsPipeline } from "../src/pipeline/pipeline.ts";
import { MemoryStore } from "../src/pipeline/store.ts";
import { MemoryPager } from "../src/pipeline/holds.ts";
import { RatingBook } from "../src/elo/engine.ts";
import { RULES } from "../src/elo/rules/index.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";
import { FixtureMatcher } from "../src/ingest/matcher.ts";
import { buildDirectory } from "../src/registry/directory.ts";
import { loadConfig } from "../src/config/index.ts";
import type { Fixture } from "../src/domain/types.ts";
import type { SourceReport } from "../src/ingest/types.ts";

class FakeDeployer implements HyperCoreDeployer {
  oracle: Record<string, string>[] = [];
  halts: string[] = [];
  async setOracle(o: Record<string, string>) {
    this.oracle.push(o);
  }
  async haltTrading(a: string) {
    this.halts.push(a);
  }
}

describe("oracle-pusher-hc (B§6): every 3 s, unchanged between results, ±15% clamp", () => {
  test("pushes every Tier-1 club on every step, converging within the clamp", async () => {
    const dep = new FakeDeployer();
    const client = new HyperCoreOracleClient(dep, (c) => ({ "fb:arsenal": "ARS", "fb:liverpool": "LIV" })[c], false);
    const rows: PushRecord[] = [];
    const truth = new Map([["fb:arsenal", 100], ["fb:liverpool", 200]]);
    const p = new Publisher({ venue: "hc", client, store: { lastPublished: async () => new Map([["fb:arsenal", 100], ["fb:liverpool", 100]]), record: async (r) => void rows.push(...r) }, truth: async () => truth, clubs: async () => ["fb:arsenal", "fb:liverpool"] });
    for (let i = 0; i < 6; i++) await p.step();
    // unchanged club still pushed every step (cadence), moving club clamped: 115, 132.25, 152.09, 174.9, 200, 200
    expect(dep.oracle.length).toBe(6);
    expect(dep.oracle.map((o) => o.ARS)).toEqual(["100", "100", "100", "100", "100", "100"]);
    expect(dep.oracle.map((o) => Number(o.LIV))).toEqual([115, 132.25, 152.09, 174.9, 200, 200]);
    expect(rows.every((r) => r.status === "sent")).toBe(true);
  });

  test("halt-guard: only dissolved or expelled; market then stays at the last mark", async () => {
    const dep = new FakeDeployer();
    const g = new HaltGuard(dep, false);
    await expect(g.halt("fb:arsenal", "ARS", "points deduction", 123.4)).rejects.toThrow(/dissolved, expelled/);
    await expect(g.halt("fb:arsenal", "ARS", "integrity flag", 123.4)).rejects.toThrow();
    const rec = await g.halt("fb:arsenal", "ARS", "expelled", 123.456);
    expect(rec.lastMark).toBe("123.46");
    expect(dep.halts).toEqual(["ARS"]);
    expect(dep.oracle.at(-1)).toEqual({ ARS: "123.46" });
    // the pusher skips halted clubs, so the oracle stays at the last mark
    const client = new HyperCoreOracleClient(dep, () => "ARS", false);
    const p = new Publisher({ venue: "hc", client, store: { lastPublished: async () => new Map([["fb:arsenal", 123.46]]), record: async () => {} }, truth: async () => new Map([["fb:arsenal", 90]]), clubs: async () => ["fb:arsenal"], halted: async () => g.haltedClubs() });
    const n = dep.oracle.length;
    await p.step();
    expect(dep.oracle.length).toBe(n);
  });

  test("HyperCore price strings: 5 significant figures", () => {
    expect(hcPx(123.456)).toBe("123.46");
    expect(hcPx(1554.4321)).toBe("1554.4");
    expect(hcPx(0.0123456)).toBe("0.012346");
  });
});

describe("POST /v1/orders builder (B§10)", () => {
  const env = {
    isMainnet: false,
    builder: "0x00000000000000000000000000000000000000b1" as const,
    hcAssetIndex: (c: string) => (c === "fb:arsenal" ? 110000 : undefined),
    elysium: { chainId: 99801, engine: "0x00000000000000000000000000000000000000e1" as const, usdc: "0x00000000000000000000000000000000000000c1" as const },
    now: () => 1_700_000_000_000,
  };
  const user = "0x0000000000000000000000000000000000000abc" as const;
  test("Tier 1: isolated ≤ 3x, IOC order carrying our builder code", () => {
    const o = buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user, amount: "10", leverage: 3, limitPx: 105.5 }, env) as any;
    expect(o.steps[0].action).toEqual({ type: "updateLeverage", asset: 110000, isCross: false, leverage: 3 });
    expect(o.steps[1].action.builder).toEqual({ b: env.builder, f: 50 });
    expect(o.steps[1].action.orders[0]).toMatchObject({ a: 110000, b: true, p: "105.5", s: "10" });
    expect(o.steps[1].typedData.message.source).toBe("b");
    expect(() => buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user, amount: "1", leverage: 3.5, limitPx: 100 }, env)).toThrow(OrderError);
    expect(() => buildOrder({ tier: 1, clubId: "fb:sunderland", side: "long", user, amount: "1", leverage: 2, limitPx: 100 }, env)).toThrow(/not listed/);
  });
  test("Tier 2: ≤ 2x, approve + open calldata", () => {
    const o = buildOrder({ tier: 2, clubId: "fb:arsenal", side: "short", user, amount: "1000000", leverage: 2 }, env) as any;
    expect(o.transactions).toHaveLength(2);
    expect(o.transactions[1].to).toBe(env.elysium.engine);
    expect(() => buildOrder({ tier: 2, clubId: "fb:arsenal", side: "long", user, amount: "1", leverage: 2.01 }, env)).toThrow(/at most 2x/);
  });
  test("Tier 1 needs the builder address; the fee itself is fixed (N-063)", () => {
    expect(() => buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user, amount: "1", leverage: 1, limitPx: 1 }, { ...env, builder: undefined })).toThrow(/HL_BUILDER_ADDRESS/);
  });
});

describe("HyperCore L1 signing (known test vector)", () => {
  test("matches the published SDK vector", async () => {
    const acct = privateKeyToAccount("0x0123456789012345678901234567890123456789012345678901234567890123");
    const action = { type: "dummy", num: 100000000000 };
    const main = await acct.signTypedData(l1TypedData(action, 0, true));
    const testnet = await acct.signTypedData(l1TypedData(action, 0, false));
    expect(main.slice(2, 66)).toBe("053749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298");
    expect(testnet.slice(2, 66)).toBe("542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510");
    expect(actionHash(action, 0)).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("results-ingest service", () => {
  const F = "fb:EPL:2026-12-06:tottenham:arsenal";
  const cal: Fixture[] = [{ id: F, sport: "fb", home: "fb:tottenham", away: "fb:arsenal", startTs: new Date("2026-12-06T16:30:00Z"), status: "live" }];
  const rep = (source: string, hs: number): SourceReport => ({ source, sport: "fb", comp: "EPL", homeName: "Tottenham Hotspur", awayName: "Arsenal", kickoff: new Date("2026-12-06T16:30:00Z"), homeScore: hs, awayScore: 1, status: "final" });
  test("stores only changed reports; first final report opens the pool window (full time)", async () => {
    const store = new MemoryStore(cal);
    const kv = new MemoryKV();
    const pipeline = new ResultsPipeline({ store, book: new RatingBook(RULES), holds: new KVHolds(kv), pager: new MemoryPager(), sources: { fb: ["espn", "football-data.org", "thesportsdb"] } as never, scales: new ScaleSchedule(() => []) });
    const fullTime: string[] = [];
    const deps = { matcher: new FixtureMatcher(buildDirectory({ fdNames: ["Tottenham", "Arsenal"], shadow: new Map() }), () => cal), pipeline, kv, onFullTime: async (f: string) => void fullTime.push(f), now: () => new Date("2026-12-06T18:25:00Z") };
    const stats: IngestStats = { reports: 0, observed: 0, unchanged: 0, unmatched: [], errors: [] };
    await ingestReports([rep("espn", 1), rep("espn", 1), rep("thesportsdb", 1), rep("espn", 1)], deps, stats);
    expect(stats).toMatchObject({ reports: 4, observed: 2, unchanged: 2 });
    expect(store.obs).toHaveLength(2);
    expect(fullTime).toEqual([F]);
    expect(store.results.get(F)?.outcome).toEqual({ homeScore: 1, awayScore: 1, status: "final" });
  });
  test("full time after an earlier non-final report (postponed, then played): the first final report still opens the window, once", async () => {
    const store = new MemoryStore(cal);
    const kv = new MemoryKV();
    const pipeline = new ResultsPipeline({ store, book: new RatingBook(RULES), holds: new KVHolds(kv), pager: new MemoryPager(), sources: { fb: ["espn", "football-data.org", "thesportsdb"] } as never, scales: new ScaleSchedule(() => []) });
    const fullTime: string[] = [];
    const deps = { matcher: new FixtureMatcher(buildDirectory({ fdNames: ["Tottenham", "Arsenal"], shadow: new Map() }), () => cal), pipeline, kv, onFullTime: async (f: string) => void fullTime.push(f), now: () => new Date("2026-12-06T18:25:00Z") };
    const stats: IngestStats = { reports: 0, observed: 0, unchanged: 0, unmatched: [], errors: [] };
    const live = (source: string, hs: number): SourceReport => ({ ...rep(source, hs), status: "postponed" });
    await ingestReports([live("espn", 0), live("espn", 1), rep("espn", 1), rep("thesportsdb", 1)], deps, stats);
    expect(fullTime).toEqual([F]);
  });
});

describe("regression job", () => {
  test("football steps on 1–7 July, plan fixed at the first step, once per day", async () => {
    const book = new RatingBook(RULES);
    book.set("fb:a", 1600);
    book.set("fb:b", 1400);
    const kv = new MemoryKV();
    expect(await regressionTick("fb", book, kv, "2027-06-30")).toHaveLength(0);
    for (const d of ["2027-07-01", "2027-07-02", "2027-07-03", "2027-07-04", "2027-07-05", "2027-07-06", "2027-07-07"]) {
      await regressionTick("fb", book, kv, d);
      await regressionTick("fb", book, kv, d); // repeated run on the same day: no double step
    }
    expect(book.get("fb:a")).toBeCloseTo(1590, 9);
    expect(book.get("fb:b")).toBeCloseTo(1410, 9);
  });
  test("NFL/NBA dates from the configured season start; tennis and cricket none", () => {
    expect(regressionDatesFor("nba", 2027, "2027-10-19")).toEqual(["2027-10-12", "2027-10-13", "2027-10-14", "2027-10-15", "2027-10-16", "2027-10-17", "2027-10-18"]);
    expect(regressionDatesFor("ten", 2027)).toEqual([]);
    expect(regressionDatesFor("cri", 2027)).toEqual([]);
  });
});

describe("live mode banner and config", () => {
  test("only in-progress events, from the public scoreboard", () => {
    const p = { events: [
      { competitions: [{ status: { type: { state: "in", shortDetail: "67'" } }, competitors: [{ homeAway: "home", team: { displayName: "Arsenal" }, score: "1" }, { homeAway: "away", team: { displayName: "Chelsea" }, score: "0" }] }] },
      { competitions: [{ status: { type: { state: "post" } }, competitors: [] }] },
    ] };
    expect(parseLiveEvents(p)).toMatchObject([{ homeName: "Arsenal", homeScore: "1", clock: "67'" }]);
  });
  test("geo-block list: US, GB, IN plus configured extras", () => {
    expect(loadConfig({}).geoBlocked).toEqual(["US", "GB", "IN"]);
    expect(loadConfig({ GEO_BLOCKED: "fr, us" }).geoBlocked).toEqual(["US", "GB", "IN", "FR"]);
    expect(loadConfig({}).DRY_RUN).toBe("1");
  });
});

describe("keys never reach logs", () => {
  test("fetch errors redact query keys and TheSportsDB path keys", async () => {
    const { getJson, redactUrl } = await import("../src/ingest/types.ts");
    expect(redactUrl("https://api.cricapi.com/v1/matches?apikey=SECRET&offset=0")).toBe("https://api.cricapi.com/v1/matches");
    expect(redactUrl("https://www.thesportsdb.com/api/v1/json/SECRET/eventsday.php?d=2026-12-07&l=4328")).toBe("https://www.thesportsdb.com/api/v1/json/***/eventsday.php");
    const failing = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    const err = await getJson("https://www.thesportsdb.com/api/v1/json/SECRET/x.php?k=SECRET2", failing).catch((e) => String(e));
    expect(err).not.toContain("SECRET");
    const throwing = (async () => { throw new Error("connect failed to https://x/?apikey=SECRET"); }) as unknown as typeof fetch;
    expect(await getJson("https://api.cricapi.com/v1/matches?apikey=SECRET", throwing).catch((e) => String(e))).not.toContain("SECRET");
  });
});

describe("source requests time out (N-082: a hanging source must not hold the queue)", () => {
  test("getJson gives up on a request that never answers", async () => {
    const { getJson } = await import("../src/ingest/types.ts");
    // a fetcher that hangs until aborted, like a TLS handshake that never completes
    const hang = ((_: string, init?: RequestInit) =>
      new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))))) as unknown as typeof fetch;
    const t0 = Date.now();
    await expect(getJson("https://example.invalid/x?key=secret", hang, {}, 50)).rejects.toThrow("TimeoutError");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});
