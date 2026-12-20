#!/usr/bin/env bun
/**
 * The USDC/$CLBR Uniswap v4 pool plan (SPEC_NOTES N-131): the pool opens single-sided with the 10%
 * liquidity bucket (100,000,000 $CLBR, no USDC), in a concentrated range from just above the start
 * price up to `--upper` times it. Buyers' USDC moves the price up into the range.
 *
 * Which token is currency0 depends on the two addresses, and $CLBR's address is only known when it
 * is deployed, so the plan prints both cases; DeployLaunch uses the one that applies.
 *
 *   bun scripts/clbr-pool-plan.ts [--start 0.001] [--upper 100] [--fee 10000] [--spacing 200]
 *   prints the CLBR_POOL_* lines for contracts/.env
 */
const arg = (k: string, d: number) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};

export const CLBR_DECIMALS = 18;
export const USDC_DECIMALS = 6;
export const BUCKET = 100_000_000n * 10n ** 18n;
const Q96 = 2 ** 96;
const MIN_TICK = -887272;
const MAX_TICK = 887272;

const tickOf = (p: number) => Math.log(p) / Math.log(1.0001);
const sqrtAt = (tick: number) => Math.sqrt(1.0001 ** tick);

export interface PoolPlan {
  /** $CLBR is currency0 (its address sorts below USDC's) */
  clbrIs0: boolean;
  startSqrtPriceX96: bigint;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
}

/**
 * startUsd: USDC per $CLBR at the start; upper: the range's top as a multiple of it. The position
 * holds only $CLBR, so the start price sits just outside the range on the side that needs no USDC.
 */
export function plan(clbrIs0: boolean, startUsd: number, upper: number, spacing: number, amount = BUCKET): PoolPlan {
  if (!(startUsd > 0) || !(upper > 1)) throw new Error("start must be > 0 and upper > 1");
  const raw = (usd: number) => (usd * 10 ** USDC_DECIMALS) / 10 ** CLBR_DECIMALS; // raw USDC per raw CLBR
  const amt = Number(amount);
  let tickLower: number, tickUpper: number, priceStart: number, L: number;
  if (clbrIs0) {
    // price = token1/token0 = USDC per CLBR: rises with $CLBR; only token0 above the current price
    priceStart = raw(startUsd);
    const t0 = tickOf(priceStart);
    tickLower = Math.floor(t0 / spacing) * spacing + spacing;
    tickUpper = Math.floor(tickOf(raw(startUsd * upper)) / spacing) * spacing;
    const sa = sqrtAt(tickLower), sb = sqrtAt(tickUpper);
    L = (amt * sa * sb) / (sb - sa);
  } else {
    // price = token1/token0 = CLBR per USDC: falls as $CLBR rises; only token1 below the current price
    priceStart = 1 / raw(startUsd);
    const t0 = tickOf(priceStart);
    tickUpper = Math.ceil(t0 / spacing) * spacing - spacing;
    tickLower = Math.ceil(tickOf(1 / raw(startUsd * upper)) / spacing) * spacing;
    const sa = sqrtAt(tickLower), sb = sqrtAt(tickUpper);
    L = amt / (sb - sa);
  }
  if (tickLower < MIN_TICK || tickUpper > MAX_TICK || tickLower >= tickUpper) throw new Error("range out of bounds");
  // 0.1% under the exact figure, so the bucket always covers what the pool asks (float rounding)
  const liquidity = BigInt(Math.floor(L * 0.999));
  const startSqrtPriceX96 = BigInt(Math.floor(Math.sqrt(priceStart) * Q96));
  return { clbrIs0, startSqrtPriceX96, tickLower, tickUpper, liquidity };
}

export function envLines(startUsd: number, upper: number, fee: number, spacing: number): string[] {
  const out = [`# USDC/CLBR v4 pool (N-131): start ${startUsd} USDC per CLBR, range up to ${startUsd * upper}, fee ${fee / 10_000}%, spacing ${spacing}`, `CLBR_POOL_FEE=${fee}`, `CLBR_POOL_TICK_SPACING=${spacing}`];
  for (const [sfx, is0] of [["0", true], ["1", false]] as const) {
    const p = plan(is0, startUsd, upper, spacing);
    out.push(`# if CLBR sorts ${is0 ? "below" : "above"} USDC`, `CLBR_POOL_START_SQRT_PRICE_X96_IF${sfx}=${p.startSqrtPriceX96}`, `CLBR_POOL_TICK_LOWER_IF${sfx}=${p.tickLower}`, `CLBR_POOL_TICK_UPPER_IF${sfx}=${p.tickUpper}`, `CLBR_POOL_LIQUIDITY_IF${sfx}=${p.liquidity}`);
  }
  return out;
}

if (import.meta.main) console.log(envLines(arg("start", 0.001), arg("upper", 100), arg("fee", 10_000), arg("spacing", 200)).join("\n"));
