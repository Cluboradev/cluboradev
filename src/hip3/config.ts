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
