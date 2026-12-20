import { HIP3, DEPLOY } from "../spec/params.ts";
import type { Market } from "../markets/catalog.ts";

/**
 * HIP-3 configuration (B§6) for the Tier-1 dex:
 *   isolated margin only · max leverage 3x · OI cap $750k per club at launch ·
 *   funding multiplier 0.25 · oracle push every 3 s · haltTrading only on dissolution/expulsion.
 */
export interface Hip3Asset {
  clubId: string;
  coin: string; // asset name on the dex
  szDecimals: number;
  oraclePx: string;
  onlyIsolated: true;
  maxLeverage: number;
  oiCapUsd: number;
  fundingMultiplier: string;
}

/** Asset names: the ticker; a sport suffix only if two flagships share a ticker (N-067). */
export function hip3Coins(flagships: Market[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const m of flagships) count.set(m.ticker, (count.get(m.ticker) ?? 0) + 1);
  return new Map(flagships.map((m) => [m.clubId, count.get(m.ticker)! > 1 ? `${m.ticker}${m.sport.toUpperCase()}` : m.ticker]));
}

/** Size decimals so a 1-unit step is a few cents at Form Prices of 10–2000 (N-067). */
export function szDecimalsFor(px: number): number {
  return px >= 100 ? 2 : px >= 10 ? 3 : 4;
}

export function hip3Plan(flagships: Market[], truePx: Map<string, number>, fmtPx: (px: number) => string): Hip3Asset[] {
  if (flagships.length > DEPLOY.tier1MaxMarkets) throw new Error(`HIP-3 board is up to ${DEPLOY.tier1MaxMarkets} markets`);
  const coins = hip3Coins(flagships);
  return flagships.map((m) => {
    const px = truePx.get(m.clubId);
    if (px == null) throw new Error(`no Form Price for ${m.clubId}`);
    return {
      clubId: m.clubId,
      coin: coins.get(m.clubId)!,
      szDecimals: szDecimalsFor(px),
      oraclePx: fmtPx(px),
      onlyIsolated: true,
      maxLeverage: HIP3.maxLeverage,
      oiCapUsd: HIP3.oiCapPerClubUsd,
      fundingMultiplier: String(HIP3.fundingMultiplier),
    };
  });
}

/**
 * B§6 OI cap: "$750k. Raised 50%/month if there have been no integrity flags and depth ≥ 3× cap."
 * Evaluated monthly per club; depth = resting notional within ±2% of mid on both sides (N-068).
 */
export function nextOiCap(currentCap: number, integrityFlags: number, depthUsd: number): number {
  if (integrityFlags > 0) return currentCap;
  if (depthUsd < HIP3.oiCapRaiseMinDepthMultiple * currentCap) return currentCap;
  return currentCap * (1 + HIP3.oiCapMonthlyRaise);
}

export function bookDepthUsd(levels: { bids: { px: string; sz: string }[]; asks: { px: string; sz: string }[] }, bandFrac = 0.02): number {
  const bestBid = Number(levels.bids[0]?.px ?? 0);
  const bestAsk = Number(levels.asks[0]?.px ?? 0);
  if (!bestBid || !bestAsk) return 0;
  const mid = (bestBid + bestAsk) / 2;
  const sum = (side: { px: string; sz: string }[]) =>
    side.filter((l) => Math.abs(Number(l.px) - mid) <= mid * bandFrac).reduce((a, l) => a + Number(l.px) * Number(l.sz), 0);
  return sum(levels.bids) + sum(levels.asks);
}

/**
 * The two Tier-1 routes of the spec (B§2, B§11 M5; O "HIP-3 flagship board"; N-123), set by HIP3_ROUTE:
 *   sub    (a) sub-deployer on an existing exchange: the dex owner adds our address with setSubDeployers
 *   launch (b) our own exchange via Kinetiq Launch (1,000 HYPE operator bond, a pool of at least 500K HYPE
 *              before fund()); Kinetiq registers the first asset, later tickers and the oracle go through
 *              the sub-deployer addresses we control
 * Either way our wallet acts on one dex (HL_DEX) as a sub-deployer. There is no third route: deploying
 * a dex of our own needs the HIP-3 stake ("Insufficient stake" without it).
 */
export type Hip3Route = "sub" | "launch";
/** undefined = HIP-3 off (V1 launches on Elysium only; the flagship board is V2, N-129) */
export function hip3Route(v: string | undefined): Hip3Route | undefined {
  const r = (v ?? "").trim();
  if (!r) return undefined;
  if (r !== "sub" && r !== "launch") throw new Error(`HIP3_ROUTE ${r}: the spec has two routes, sub (a) and launch (b)`);
  return r;
}
/** the deploy and check scripts: a route must be named (dry run by default) */
export function needRoute(v: string | undefined): Hip3Route {
  const r = hip3Route(v);
  if (!r) throw new Error("HIP-3 is off (V1, N-129): HIP3_ROUTE is unset. Pass --route sub|launch to plan the V2 flagship board (dry run)");
  return r;
}
export function checkDexName(d: string): string {
  if (!/^[a-z]{2,4}$/.test(d)) throw new Error(`dex name ${d}: 2-4 lowercase letters (Hyperliquid)`);
  return d;
}

/**
 * The deployer actions we need on the dex, each granted by its owner with setSubDeployers (B§6):
 * list the flagships, push the oracle every 3 s, set the OI caps and the 0.25 funding multiplier,
 * and halt a dissolved or expelled club. Isolated margin and 3x come with registerAsset.
 */
export const SUB_DEPLOYER_VARIANTS = ["registerAsset", "setOracle", "setOpenInterestCaps", "setFundingMultipliers", "haltTrading"] as const;

/** a dex from Hyperliquid's perpDexs: subDeployers is a list of [variant, users] */
export interface PerpDexInfo {
  name: string;
  fullName?: string;
  deployer: string;
  oracleUpdater: string | null;
  subDeployers?: [unknown, string[]][];
}

/** the variants of SUB_DEPLOYER_VARIANTS the dex has not granted to `user` (the dex owner has them all) */
export function missingGrants(dex: PerpDexInfo, user: string): string[] {
  const me = user.toLowerCase();
  if (dex.deployer.toLowerCase() === me) return [];
  const has = new Set((dex.subDeployers ?? []).filter(([, users]) => users.some((u) => u.toLowerCase() === me)).map(([v]) => (typeof v === "string" ? v : JSON.stringify(v))));
  return SUB_DEPLOYER_VARIANTS.filter((v) => !has.has(v));
}

/** listings: the first 3 assets of any dex are free; the rest are bought at the deploy auction (HIP-3) */
export function listingCost(assetsOnDex: number, ours: number, freeListings: number): { free: number; auction: number } {
  const free = Math.max(0, Math.min(ours, freeListings - assetsOnDex));
  return { free, auction: ours - free };
}

/** the deployment record (contracts/deployments/hl-<network>.json), written by scripts/hip3-deploy.ts */
export interface Hip3Deployment {
  network: "testnet" | "mainnet";
  route?: Hip3Route;
  apiUrl: string;
  dexes: string[];
  builder: string;
  oracleUpdater: string;
  assets: { clubId: string; dex: string; coin: string; assetId: number; szDecimals: number }[];
}

/** HIP-3 asset id: "100000 + perp_dex_index * 10000 + index_in_meta" (Hyperliquid asset ids page) */
export const hip3AssetId = (dexIndex: number, indexInMeta: number) => 100_000 + dexIndex * 10_000 + indexInMeta;

