import { describe, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { MemoryKV } from "../src/infra/kv.ts";
import { Alerter } from "../src/alerts/alerter.ts";
import { checkHip3Builder, checkHip3Push, LIMITS } from "../src/alerts/checks.ts";
import { HcPusher, stepToward, HL_PUSH_INTERVAL_MS } from "../src/oracle/hypercore.ts";
import { hip3AssetId, hip3Route, needRoute, listingCost, missingGrants, SUB_DEPLOYER_VARIANTS } from "../src/hip3/config.ts";
import { hip3On, loadConfig } from "../src/config/index.ts";
import { sendAssetTypedData, approveBuilderFeeTypedData } from "../src/hl/signing.ts";
import { hip3Assets } from "../src/services/hip3-part.ts";
import { flagshipMarkets, marketCatalog } from "../src/markets/catalog.ts";

const acct = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

describe("HIP-3 Tier 1: Hyperliquid's rules (docs/HIP3.md)", () => {
  test("asset id: 100000 + perp_dex_index * 10000 + index_in_meta (docs example test:ABC → 110000)", () => {
    expect(hip3AssetId(1, 0)).toBe(110_000);
    expect(hip3AssetId(296, 2)).toBe(3_060_002);
  });
  test("the spec's two routes only (B§2): sub (a) and launch (b); our own staked dex is not one", () => {
    expect(hip3Route("sub")).toBe("sub");
    expect(hip3Route("launch")).toBe("launch");
    expect(() => hip3Route("own")).toThrow(/two routes/);
  });
  test("V1 (N-129): HIP3_ROUTE unset means HIP-3 off; the deploy and check scripts need a route named", () => {
    expect(hip3Route(undefined)).toBeUndefined();
    expect(hip3Route(" ")).toBeUndefined();
    expect(() => needRoute(undefined)).toThrow(/HIP-3 is off/);
    expect(needRoute("sub")).toBe("sub");
    expect(hip3On(loadConfig({}))).toBe(false);
    expect(hip3On(loadConfig({ HIP3_ROUTE: "" }))).toBe(false);
    expect(hip3On(loadConfig({ HIP3_ROUTE: "launch" }))).toBe(true);
    expect(() => loadConfig({ HIP3_ROUTE: "own" })).toThrow();
  });
  test("sub-deployer grants read from perpDexs: what the dex owner has not yet given us", () => {
    const me = acct.address;
    const dex = { name: "xyz", deployer: "0x00000000000000000000000000000000000000aa", oracleUpdater: null, subDeployers: [["setOracle", [me.toLowerCase()]], ["registerAsset", ["0x00000000000000000000000000000000000000bb"]], [{ hip3Star: "order" }, [me]]] as [unknown, string[]][] };
    expect(missingGrants(dex, me)).toEqual(["registerAsset", "setOpenInterestCaps", "setFundingMultipliers", "haltTrading"]);
    expect(missingGrants({ ...dex, subDeployers: SUB_DEPLOYER_VARIANTS.map((v) => [v, [me]] as [unknown, string[]]) }, me)).toEqual([]);
    expect(missingGrants({ ...dex, deployer: me }, me)).toEqual([]);
  });
  test("listings: the first 3 assets of a dex are free, the rest at the deploy auction", () => {
    expect(listingCost(0, 15, 3)).toEqual({ free: 3, auction: 12 });
    expect(listingCost(2, 15, 3)).toEqual({ free: 1, auction: 14 });
    expect(listingCost(7, 15, 3)).toEqual({ free: 0, auction: 15 });
  });
  test("the oracle cadence is 3 s and never under Hyperliquid's 2.5 s", () => {
    expect(HL_PUSH_INTERVAL_MS).toBe(3_000);
  });
});

describe("the tennis flagship slot (N-120)", () => {
  const cat = marketCatalog();
  test("the most-traded tennis player; before any volume, the highest Form Price", () => {
    const tennis = cat.filter((m) => m.sport === "ten");
    const [a, b] = [tennis[0]!.clubId, tennis[1]!.clubId];
    expect(flagshipMarkets(cat, (c) => (c === b ? 5 : 0), () => 100).at(-1)!.clubId).toBe(b);
    expect(flagshipMarkets(cat, () => 0, (c) => (c === a ? 150 : 100)).at(-1)!.clubId).toBe(a);
    expect(flagshipMarkets(cat, () => 0, () => 100)).toHaveLength(15);
  });
});

describe("oracle-pusher-hc (B§1, B§5, B§6)", () => {
  const assets = [
    { clubId: "fb:arsenal", dex: "dxa", coin: "ARS", szDecimals: 2 },
    { clubId: "fb:liverpool", dex: "dxa", coin: "LIV", szDecimals: 2 },
    { clubId: "nba:lakers", dex: "dxb", coin: "LAL", szDecimals: 2 },
  ];
  function setup(truth: Map<string, number>, opts: { fail?: string; dry?: boolean; halted?: string[] } = {}) {
    const sent: { dex: string; px: Record<string, string> }[] = [];
    const rows: { clubId: string; px: number; status: string }[] = [];
    const p = new HcPusher({
      assets,
      deployerFor: (dex) => ({
        setOracle: async (px) => {
          if (dex === opts.fail) throw new Error("Oracle update too frequent");
          sent.push({ dex, px });
        },
      }),
      truth: async () => truth,
      halted: async () => new Set(opts.halted ?? []),
      record: async (r) => void rows.push(...r),
      dryRun: !!opts.dry,
      log: () => {},
    });
    return { p, sent, rows };
  }
  test("one setOracle per dex with every asset of the dex, every pass, even with no change", async () => {
    const { p, sent } = setup(new Map([["fb:arsenal", 120], ["fb:liverpool", 110], ["nba:lakers", 95]]));
    await p.step();
    await p.step();
    expect(sent).toHaveLength(4);
    expect(sent.filter((s) => s.dex === "dxa").every((s) => Object.keys(s.px).sort().join() === "ARS,LIV")).toBe(true);
    expect(sent.find((s) => s.dex === "dxb")!.px).toEqual({ LAL: "95" });
  });
  test("a new result moves the oracle in ±15% steps until it reaches the Form Price; changes recorded once", async () => {
    const truth = new Map([["fb:arsenal", 100], ["fb:liverpool", 100], ["nba:lakers", 100]]);
    const { p, sent, rows } = setup(truth);
    await p.step();
    truth.set("fb:arsenal", 150);
    await p.step();
    expect(sent.at(-2)!.px.ARS).toBe("115");
    await p.step();
    expect(sent.at(-2)!.px.ARS).toBe("132.25");
    await p.step();
    expect(sent.at(-2)!.px.ARS).toBe("150");
    await p.step();
    expect(rows.filter((r) => r.clubId === "fb:arsenal").map((r) => r.px)).toEqual([100, 115, 132.25, 150]);
    expect(stepToward(100, 50)).toBe(85);
    expect(stepToward(undefined, 50)).toBe(50);
  });
  test("a halted club keeps its last mark", async () => {
    const truth = new Map([["fb:arsenal", 100], ["fb:liverpool", 100], ["nba:lakers", 100]]);
    const s = setup(truth, { halted: [] });
    await s.p.step();
    const h = setup(truth, { halted: ["fb:arsenal"] });
    h.p.last.set("fb:arsenal", 100);
    truth.set("fb:arsenal", 140);
    await h.p.step();
    expect(h.sent.find((x) => x.dex === "dxa")!.px.ARS).toBe("100");
  });
  test("a failing dex is reported; the others still push; dry run sends nothing", async () => {
    const truth = new Map([["fb:arsenal", 100], ["fb:liverpool", 100], ["nba:lakers", 100]]);
    const { p, sent } = setup(truth, { fail: "dxa" });
    const res = await p.step();
    expect(res.find((r) => r.dex === "dxa")).toMatchObject({ ok: false, error: "Oracle update too frequent" });
    expect(sent.map((s) => s.dex)).toEqual(["dxb"]);
    const dry = setup(truth, { dry: true });
    const r2 = await dry.p.step();
    expect(dry.sent).toHaveLength(0);
    expect(r2.every((r) => r.ok)).toBe(true);
    expect(dry.rows.every((r) => r.status === "dry-run")).toBe(true);
  });
  test("before a deployment, the planned 15 on the one configured dex (dry run)", () => {
    const { assets: a, deployed } = hip3Assets(undefined, "xyz", () => 100);
    expect(deployed).toBe(false);
    expect(a).toHaveLength(15);
    expect(new Set(a.map((x) => x.dex))).toEqual(new Set(["xyz"]));
    expect(hip3Assets(undefined, "", () => 100).assets).toEqual([]);
  });
});

describe("HIP-3 alerts (docs/alerts.md)", () => {
  const mk = () => {
    const posts: string[] = [];
    const al = new Alerter({ kv: new MemoryKV(), chainId: 46630, source: "worker", now: () => 1_800_000_000_000, log: () => {}, send: async (t) => void posts.push(t) });
    return { al, posts };
  };
  test("hip3-push-failing-<dex> after 10 failed passes in a row; cleared when it pushes", async () => {
    const { al, posts } = mk();
    for (let i = 0; i < LIMITS.hip3PushFailsInRow - 1; i++) await checkHip3Push(al, [{ dex: "dxa", ok: false, error: "x" }]);
    await al.flush();
    expect(posts).toHaveLength(0);
    await checkHip3Push(al, [{ dex: "dxa", ok: false, error: "Oracle update too frequent" }, { dex: "dxb", ok: true }]);
    await al.flush();
    expect(posts[0]).toContain("hip3-push-failing-dxa");
    expect(posts[0]).toContain("Oracle update too frequent");
    await checkHip3Push(al, [{ dex: "dxa", ok: true }]);
    await al.flush();
    expect(posts[1]).toContain("CLEARED · hip3-push-failing-dxa");
  });
  test("hip3-builder-low under 100 USDC", async () => {
    const { al, posts } = mk();
    await checkHip3Builder(al, 150, "0x97b63dbb53ece397b95b572fa92fede95b0e2cca");
    await checkHip3Builder(al, 99.5, "0x97b63dbb53ece397b95b572fa92fede95b0e2cca");
    await al.flush();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("hip3-builder-low");
  });
});

describe("user-signed actions (Hyperliquid Python SDK types)", () => {
  test("sendAsset: the user moves margin into a flagship dex and signs it", async () => {
    const td = sendAssetTypedData({ destination: acct.address, sourceDex: "", destinationDex: "dxa", token: "USDC", amount: "20", nonce: 1_800_000_000_000 }, false);
    expect(td.domain).toEqual({ name: "HyperliquidSignTransaction", version: "1", chainId: 0x66eee, verifyingContract: "0x0000000000000000000000000000000000000000" });
    expect(td.message.hyperliquidChain).toBe("Testnet");
    expect(td.action).toMatchObject({ type: "sendAsset", signatureChainId: "0x66eee", destinationDex: "dxa", fromSubAccount: "" });
    const sig = await acct.signTypedData(td as never);
    expect(await recoverTypedDataAddress({ ...(td as any), signature: sig })).toBe(acct.address);
  });
  test("approveBuilderFee: 0.05% maximum for the builder, signed by the main wallet", () => {
    const td = approveBuilderFeeTypedData("0x97B63DBb53eCE397B95b572fa92FeDe95b0e2cCA", "0.05%", 1, false) as any;
    expect(td.primaryType).toBe("HyperliquidTransaction:ApproveBuilderFee");
    expect(td.types["HyperliquidTransaction:ApproveBuilderFee"].map((x: any) => x.name)).toEqual(["hyperliquidChain", "maxFeeRate", "builder", "nonce"]);
    expect(td.message.maxFeeRate).toBe("0.05%");
  });
});

import { buildOrder, tier1Size } from "../src/orders/build.ts";
import { Tier1Reader } from "../src/api/tier1.ts";

describe("Tier 1 orders (B§10) and reads", () => {
  const builder = "0x97B63DBb53eCE397B95b572fa92FeDe95b0e2cCA" as const;
  const env = { isMainnet: false, builder, hcAssetIndex: (c: string) => (c === "fb:arsenal" ? 2_960_000 : undefined), hcAsset: (c: string) => (c === "fb:arsenal" ? { dex: "dxa", szDecimals: 2 } : undefined), elysium: { chainId: 46630 }, now: () => 1_800_000_000_000 };
  const user = acct.address;
  test("open: margin into the dex, isolated ≤ 3x, IOC order with the builder fee; size cut to the asset's decimals", () => {
    const o = buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user, amount: "1.239", leverage: 2, limitPx: 101.5, margin: "25" }, env) as any;
    expect(o.steps.map((s: any) => s.action.type)).toEqual(["sendAsset", "updateLeverage", "order"]);
    expect(o.steps[0].action).toMatchObject({ sourceDex: "", destinationDex: "dxa", amount: "25", token: "USDC" });
    expect(o.steps[1].action).toMatchObject({ asset: 2_960_000, isCross: false, leverage: 2 });
    expect(o.steps[2].action.orders[0]).toMatchObject({ a: 2_960_000, b: true, s: "1.23", r: false });
    expect(o.steps[2].action.builder).toEqual({ b: builder.toLowerCase(), f: 50 });
    expect(new Set(o.steps.map((s: any) => s.nonce)).size).toBe(3);
  });
  test("close: reduce-only, then the margin back out; staker tiers cut the fee", () => {
    const o = buildOrder({ tier: 1, action: "close", clubId: "fb:arsenal", side: "short", user, amount: "1.23", leverage: 2, limitPx: 95, margin: "25" }, { ...env, feeDiscountBps: 2_000 }) as any;
    expect(o.steps.map((s: any) => s.action.type)).toEqual(["order", "sendAsset"]);
    expect(o.steps[0].action.orders[0]).toMatchObject({ b: false, r: true });
    expect(o.steps[0].action.builder.f).toBe(40);
    expect(o.steps[1].action).toMatchObject({ sourceDex: "dxa", destinationDex: "" });
    expect(() => buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user, amount: "0.001", leverage: 2, limitPx: 100 }, env)).toThrow(/rounds to zero/);
    expect(() => buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user, amount: "1", leverage: 4, limitPx: 100 }, env)).toThrow(/at most 3x/);
    expect(tier1Size("2.50", 2)).toBe("2.5");
    expect(tier1Size("3", 2)).toBe("3");
  });
  test("reader: not live without a record; positions mapped to clubs; builder approval in tenths of a bp", async () => {
    expect(new Tier1Reader({} as never, undefined).live).toBe(false);
    const rec = { network: "testnet" as const, apiUrl: "", dexes: ["dxa"], builder: builder.toLowerCase(), oracleUpdater: builder.toLowerCase(), assets: [{ clubId: "fb:arsenal", dex: "dxa", coin: "ARS", assetId: 2_960_000, szDecimals: 2 }] };
    const st = (szi: string) => ({ marginSummary: { accountValue: "30" }, withdrawable: "5", assetPositions: [{ position: { coin: "dxa:ARS", szi, entryPx: "100", positionValue: "123", unrealizedPnl: "1.5", marginUsed: "61.5", liquidationPx: "60", leverage: { type: "isolated", value: 2 } } }] });
    const r = new Tier1Reader({ clearinghouseState: async (_u: string, dex = "") => (dex ? st("-1.23") : st("0")), maxBuilderFee: async () => 50, metaAndAssetCtxs: async () => [{ universe: [{ name: "dxa:ARS", szDecimals: 2, maxLeverage: 3 }] }, [{ oraclePx: "100", markPx: "100.1", openInterest: "3", dayNtlVlm: "500" }]] } as never, rec);
    const a = (await r.account(user)) as any;
    expect(a.positions).toEqual([expect.objectContaining({ clubId: "fb:arsenal", side: "short", size: 1.23, leverage: 2 })]);
    expect(a.builderApproved).toBe(true);
    const s = (await r.status()) as any;
    expect(s.markets[0]).toMatchObject({ clubId: "fb:arsenal", coin: "dxa:ARS", markPx: 100.1 });
  });
});

import { hlTypedData } from "../scripts/wallet-helper.ts";

describe("wallet helper /hl: Hyperliquid testnet, Tier 1 actions only", () => {
  const builder = "0x97b63dbb53ece397b95b572fa92fede95b0e2cca";
  const me = acct.address;
  const env = { isMainnet: false, builder: builder as `0x${string}`, hcAssetIndex: () => 2_960_000, hcAsset: () => ({ dex: "dxa", szDecimals: 2 }), elysium: { chainId: 46630 }, now: () => 1_800_000_000_000 };
  test("the API's own steps pass and are rebuilt from the action", () => {
    const o = buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user: me, amount: "1", leverage: 2, limitPx: 100, margin: "25" }, env) as any;
    for (const st of o.steps) expect(hlTypedData(st, me, builder)).toHaveProperty("typedData");
    expect(hlTypedData({ action: o.approveBuilderFee.action, nonce: o.approveBuilderFee.action.nonce }, me, builder)).toHaveProperty("typedData");
    const w = buildOrder({ tier: 1, action: "withdraw", clubId: "fb:arsenal", user: me, side: "long", amount: "0", leverage: 1, margin: "10" } as any, env) as any;
    expect(hlTypedData(w.steps[0], me, builder)).toHaveProperty("typedData");
  });
  test("refused: other builder, higher fee, cross margin, > 3x, transfer to someone else, mainnet, unknown action, no record", () => {
    const o = buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user: me, amount: "1", leverage: 2, limitPx: 100, margin: "25" }, env) as any;
    const [move, lev, ord] = o.steps;
    const err = (st: any, b: string | undefined = builder) => (hlTypedData(st, me, b) as any).error as string;
    expect(err({ ...ord, action: { ...ord.action, builder: { b: "0x0000000000000000000000000000000000000001", f: 50 } } })).toMatch(/builder code/);
    expect(err({ ...ord, action: { ...ord.action, builder: { b: builder, f: 100 } } })).toMatch(/0.05%/);
    expect(err({ ...ord, action: { ...ord.action, orders: [{ ...ord.action.orders[0], a: 4 }] } })).toMatch(/HIP-3/);
    expect(err({ ...lev, action: { ...lev.action, isCross: true } })).toMatch(/isolated/);
    expect(err({ ...lev, action: { ...lev.action, leverage: 5 } })).toMatch(/3x/);
    expect(err({ ...move, action: { ...move.action, destination: "0x0000000000000000000000000000000000000002" } })).toMatch(/own balances/);
    expect(err({ ...move, action: { ...move.action, hyperliquidChain: "Mainnet" } })).toMatch(/testnet only/);
    expect(err({ ...move, action: { ...move.action, extra: 1 } })).toMatch(/unexpected/);
    expect(err({ action: { ...o.approveBuilderFee.action, maxFeeRate: "0.1%" }, nonce: o.approveBuilderFee.action.nonce })).toMatch(/0.05%/);
    expect(err({ action: { type: "withdraw3", amount: "1" }, nonce: 1 })).toMatch(/not a Tier 1 action/);
    expect((hlTypedData(ord, me, undefined) as any).error).toMatch(/not deployed/);
  });
});
