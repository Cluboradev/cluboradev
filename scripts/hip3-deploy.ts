/**
 * HIP-3 Tier-1 deployment (B§2, B§6). Prints the plan by default; sends only with --send.
 *
 *   bun scripts/hip3-deploy.ts --route own|sub --dex <name> [--max-assets 3] [--send] [--mainnet]
 *
 * route own : our own exchange (Kinetiq Launch): registerAsset per flagship (the first one
 *             creates the dex schema with our oracle updater), funding multipliers 0.25, OI caps
 *             $750k. Needs the Launch stake in place first (1,000 HYPE bond + ≥ 500K HYPE pool).
 * route sub : sub-deployer on an existing exchange: prints the setSubDeployers action the dex owner
 *             signs (setOracle for our updater address); assets are registered by the owner.
 *
 * Key: the Foundry keystore named in HL_DEPLOYER_KEYSTORE, password at a hidden prompt. Mainnet requires
 * --mainnet and CONFIRM_MAINNET=hyperliquid, and is run by the operator only.
 */
import type { Address } from "viem";
import { accountFor } from "../src/keys/keystore.ts";
import { HyperliquidClient, hip3Actions } from "../src/hl/client.ts";
import { hip3Plan } from "../src/hip3/config.ts";
import { hcPx } from "../src/oracle/hypercore.ts";
import { marketCatalog } from "../src/markets/catalog.ts";
import { DEPLOY } from "../src/spec/params.ts";

export { readHidden } from "../src/keys/keystore.ts";

export function buildPlan(opts: { route: "own" | "sub"; dex: string; updater: Address; truePx: Map<string, number>; flagshipOverrides?: string[]; maxAssets?: number }) {
  const markets = marketCatalog();
  const flagships = markets.filter((m) => m.tier === 1 || opts.flagshipOverrides?.includes(m.clubId)).slice(0, opts.maxAssets ?? DEPLOY.tier1MaxMarkets);
  const assets = hip3Plan(flagships, opts.truePx, (p) => hcPx(p));
  if (opts.route === "sub") {
    return { route: "sub", assets, ownerMustSign: [hip3Actions.setSubDeployers(opts.dex, opts.updater, ["setOracle"])], weSend: [] as object[] };
  }
  const weSend: object[] = assets.map((a, i) =>
    hip3Actions.registerAsset(opts.dex, a, null, i === 0 ? { fullName: "Clubora Form Prices", collateralToken: 0, oracleUpdater: opts.updater } : null),
  );
  weSend.push(hip3Actions.setFundingMultipliers(opts.dex, Object.fromEntries(assets.map((a) => [a.coin, a.fundingMultiplier]))));
  weSend.push(hip3Actions.setOpenInterestCaps(opts.dex, Object.fromEntries(assets.map((a) => [a.coin, a.oiCapUsd]))));
  return {
    route: "own",
    assets,
    freeListings: DEPLOY.launch.freeListings,
    note: `${assets.length} assets: the first ${DEPLOY.launch.freeListings} are free, the rest are bought at the deploy auction (floor about ${DEPLOY.launch.auctionFloorHype} HYPE each)`,
    ownerMustSign: [] as object[],
    weSend,
  };
}

if (import.meta.main) {
  const arg = (k: string) => process.argv[process.argv.indexOf(k) + 1];
  const route = (arg("--route") ?? "own") as "own" | "sub";
  const dex = arg("--dex") ?? process.env.HL_DEX ?? "";
  if (!dex) throw new Error("--dex required");
  const mainnet = process.argv.includes("--mainnet");
  if (mainnet && process.env.CONFIRM_MAINNET !== "hyperliquid") throw new Error("mainnet needs CONFIRM_MAINNET=hyperliquid");
  const send = process.argv.includes("--send");
  const { connect } = await import("../src/db/client.ts");
  const { ApiData } = await import("../src/api/data.ts");
  const { sql, db } = connect();
  const truePx = await new ApiData(db, {} as never).truePrices();
  await sql.end();
  const account = send ? await accountFor("HL_DEPLOYER") : undefined;
  if (send && !account) throw new Error("set HL_DEPLOYER_KEYSTORE in .env (keystore name)");
  const updater = (process.env.HL_ORACLE_UPDATER as Address | undefined) ?? account?.address ?? "0x0000000000000000000000000000000000000000";
  const plan = buildPlan({ route, dex, updater, truePx, flagshipOverrides: (process.env.TIER1_EXTRA ?? "").split(",").filter(Boolean), maxAssets: arg("--max-assets") && process.argv.includes("--max-assets") ? Number(arg("--max-assets")) : undefined });
  console.log(JSON.stringify(plan, null, 2));
  if (send) {
    const client = new HyperliquidClient(mainnet ? "https://api.hyperliquid.xyz" : "https://api.hyperliquid-testnet.xyz", account);
    for (const a of plan.weSend) console.log(await client.exchange(a as Record<string, unknown>));
  }
}
