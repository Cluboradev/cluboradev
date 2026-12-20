/**
 * HIP-3 Tier-1 listing (B§2, B§6, B§11 M5; O "HIP-3 flagship board"; docs/HIP3.md). Dry run by default:
 * it reads the dex from Hyperliquid, prints what the dex owner must sign, what we would send and what
 * is missing. Sends only with --send, and only once every grant is in place.
 *
 *   bun --env-file=.env scripts/hip3-deploy.ts --route sub|launch [--dex <name>] [--send] [--mainnet]
 *
 * The spec's two routes (--route or HIP3_ROUTE; unset = HIP-3 off for V1, N-129, so name one):
 *   sub    (a) sub-deployer on an existing exchange: the dex owner signs ONE setSubDeployers action that
 *              adds our address (the hl-deployer wallet) for registerAsset, setOracle,
 *              setOpenInterestCaps, setFundingMultipliers and haltTrading. We then list the flagships.
 *   launch (b) our own exchange via Kinetiq Launch: Kinetiq deploys the dex (1,000 HYPE operator bond,
 *              a pool of at least 500K HYPE before fund()) and registers its first asset; later tickers
 *              and the oracle go through the sub-deployer addresses we control, so the same grants apply.
 * We send, per flagship, registerAsset (isolated only, 3x margin table, no schema: the dex exists), then
 * the funding multipliers (0.25) and the OI caps ($750k). The first 3 assets of a dex are free; the
 * rest are bought at the deploy auction price. With --send it skips assets already listed and writes
 * contracts/deployments/hl-<network>.json. Key: HL_DEPLOYER_KEYSTORE, password at a hidden prompt; it is
 * the sub-deployer, the oracle pusher and the builder address. Mainnet requires --mainnet and
 * CONFIRM_MAINNET=hyperliquid and is run by the operator only.
 */
import type { Address } from "viem";
import { mkdirSync, writeFileSync } from "node:fs";
import { accountFor } from "../src/keys/keystore.ts";
import { HyperliquidClient, hip3Actions } from "../src/hl/client.ts";
import { checkDexName, hip3AssetId, hip3Plan, needRoute, listingCost, missingGrants, SUB_DEPLOYER_VARIANTS, type Hip3Asset, type Hip3Deployment, type Hip3Route, type PerpDexInfo } from "../src/hip3/config.ts";
import { hcPx } from "../src/oracle/hypercore.ts";
import { flagshipMarkets, marketCatalog } from "../src/markets/catalog.ts";
import { DEPLOY } from "../src/spec/params.ts";

export { readHidden } from "../src/keys/keystore.ts";
export const HL_TESTNET_API = "https://api.hyperliquid-testnet.xyz";
export const HL_MAINNET_API = "https://api.hyperliquid.xyz";

/** what the route needs before we can send (shown in the dry run) */
export function routeSteps(route: Hip3Route): string[] {
  return route === "sub"
    ? ["the dex owner signs the setSubDeployers action below (one signed action, from the dex's deployer wallet)"]
    : [
        `Kinetiq Launch: the operator bonds ${DEPLOY.launch.operatorBondHype.toLocaleString("en-US")} HYPE (deployMarket), the market's pool reaches ${DEPLOY.launch.minPoolHype.toLocaleString("en-US")} HYPE, the operator calls fund() and launch()`,
        "Kinetiq registers the dex's first asset; our address is set as a sub-deployer of the dex for the variants below",
        `unwind ${DEPLOY.launch.unwindDays} days; ${DEPLOY.launch.minLinkAgeDays}-day minimum link age`,
      ];
}

export function buildPlan(opts: { route: Hip3Route; dex: string; updater: Address; truePx: Map<string, number>; volume30d?: (clubId: string) => number; maxAssets?: number; assetsOnDex?: number }) {
  const dex = checkDexName(opts.dex);
  const flagships = flagshipMarkets(marketCatalog(), opts.volume30d ?? (() => 0), (c) => opts.truePx.get(c)).slice(0, opts.maxAssets ?? DEPLOY.tier1MaxMarkets);
  const assets = hip3Plan(flagships, opts.truePx, (p) => hcPx(p));
  const cost = listingCost(opts.assetsOnDex ?? 0, assets.length, DEPLOY.launch.freeListings);
  const weSend: object[] = assets.map((a) => hip3Actions.registerAsset(dex, a, null, null));
  weSend.push(hip3Actions.setFundingMultipliers(dex, Object.fromEntries(assets.map((a) => [a.coin, a.fundingMultiplier]))));
  weSend.push(hip3Actions.setOpenInterestCaps(dex, Object.fromEntries(assets.map((a) => [a.coin, a.oiCapUsd]))));
  return {
    route: opts.route,
    dex,
    subDeployer: opts.updater.toLowerCase(),
    assets,
    steps: routeSteps(opts.route),
    ownerMustSign: [hip3Actions.setSubDeployers(dex, opts.updater, [...SUB_DEPLOYER_VARIANTS])],
    listings: { ...cost, note: `${cost.free} of ${assets.length} within the dex's 3 free listings; ${cost.auction} at the deploy auction price (floor about ${DEPLOY.launch.auctionFloorHype} HYPE each)` },
    weSend,
  };
}

/** the record from the live dex: each asset's dex index and position in its meta (asset id) */
export async function readDeployment(client: HyperliquidClient, plan: { route: Hip3Route; dex: string; assets: Hip3Asset[] }, updater: string, network: "testnet" | "mainnet"): Promise<Hip3Deployment> {
  const all = (await client.perpDexs()) as ({ name: string } | null)[];
  const out: Hip3Deployment = { network, route: plan.route, apiUrl: client.apiUrl, dexes: [plan.dex], builder: updater.toLowerCase(), oracleUpdater: updater.toLowerCase(), assets: [] };
  const idx = all.findIndex((d) => d?.name === plan.dex);
  if (idx < 0) return out;
  const meta = await client.meta(plan.dex);
  for (const a of plan.assets) {
    const i = meta.universe.findIndex((u) => u.name === `${plan.dex}:${a.coin}`);
    if (i >= 0) out.assets.push({ clubId: a.clubId, dex: plan.dex, coin: a.coin, assetId: hip3AssetId(idx, i), szDecimals: meta.universe[i]!.szDecimals });
  }
  return out;
}

if (import.meta.main) {
  const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
  const route = needRoute(arg("--route") ?? process.env.HIP3_ROUTE);
  const dexName = arg("--dex") ?? process.env.HL_DEX ?? "";
  if (!dexName) throw new Error("--dex or HL_DEX required: the existing dex we are added to (route sub) or the Kinetiq Launch dex (route launch)");
  const mainnet = process.argv.includes("--mainnet");
  if (mainnet && process.env.CONFIRM_MAINNET !== "hyperliquid") throw new Error("mainnet needs CONFIRM_MAINNET=hyperliquid");
  const send = process.argv.includes("--send");
  const { connect } = await import("../src/db/client.ts");
  const { ApiData } = await import("../src/api/data.ts");
  const { RedisKV } = await import("../src/infra/kv.ts");
  const { volume30d } = await import("../src/services/promotion.ts");
  const { sql, db } = connect();
  const truePx = await new ApiData(db, {} as never).truePrices();
  await sql.end();
  const kv = RedisKV.connect(process.env.REDIS_URL ?? "redis://localhost:6379");
  const tennis = marketCatalog().filter((m) => m.sport === "ten");
  const vols = new Map(await Promise.all(tennis.map(async (m) => [m.clubId, await volume30d(kv, m.clubId, new Date())] as const)));
  await kv.r.quit();
  const account = send ? await accountFor("HL_DEPLOYER") : undefined;
  if (send && !account) throw new Error("set HL_DEPLOYER_KEYSTORE in .env (keystore name)");
  const updater = (account?.address ?? process.env.HL_DEPLOYER_ADDRESS ?? process.env.HL_ORACLE_UPDATER ?? "0x0000000000000000000000000000000000000000") as Address;
  const client = new HyperliquidClient(mainnet ? HL_MAINNET_API : HL_TESTNET_API, account);

  // the dex as Hyperliquid has it: owner, grants, assets already listed, the auction price
  const dex = ((await client.perpDexs()) as (PerpDexInfo | null)[]).find((d) => d?.name === dexName) ?? undefined;
  const listed = dex ? (await client.meta(dexName)).universe.map((u) => u.name) : [];
  const auction = (await client.auctionStatus()) as { currentGas: string | null };
  const plan = buildPlan({ route, dex: dexName, updater, truePx, volume30d: (c) => vols.get(c) ?? 0, assetsOnDex: listed.length });
  const missing: string[] = [];
  if (!dex) missing.push(`dex ${dexName} does not exist on ${mainnet ? "mainnet" : "testnet"}${route === "launch" ? " (Kinetiq Launch creates it)" : ""}`);
  const grants = dex ? missingGrants(dex, updater) : [...SUB_DEPLOYER_VARIANTS];
  if (dex && grants.length) missing.push(`${updater.toLowerCase()} is not a sub-deployer of ${dexName} for: ${grants.join(", ")}`);
  console.log(JSON.stringify({ ...plan, hyperliquid: { dex: dex ? { name: dex.name, fullName: dex.fullName, owner: dex.deployer, oracleUpdater: dex.oracleUpdater, assetsListed: listed.length } : null, auctionPriceHype: auction.currentGas } }, null, 2));
  console.log(missing.length ? `\nNOT READY (${route === "sub" ? "route (a) sub-deployer" : "route (b) Kinetiq Launch"}):\n- ${missing.join("\n- ")}` : "\nREADY: every grant is in place");
  if (send) {
    if (missing.length) throw new Error("not sending: the grants above are missing");
    for (const a of plan.weSend as Record<string, any>[]) {
      const coin = a.registerAsset?.assetRequest?.coin as string | undefined;
      if (coin && listed.includes(coin)) {
        console.log(`skip ${coin}: already listed`);
        continue;
      }
      console.log(`${coin ?? Object.keys(a).find((k) => k !== "type")}:`, JSON.stringify(await client.exchange(a)));
    }
    const rec = await readDeployment(client, plan, updater, mainnet ? "mainnet" : "testnet");
    mkdirSync(new URL("../contracts/deployments/", import.meta.url), { recursive: true });
    writeFileSync(new URL(`../contracts/deployments/hl-${rec.network}.json`, import.meta.url), JSON.stringify(rec, null, 2) + "\n");
    console.log(`record: ${rec.assets.length} of ${plan.assets.length} assets live → contracts/deployments/hl-${rec.network}.json`);
  }
  process.exit(missing.length ? 2 : 0);
}
