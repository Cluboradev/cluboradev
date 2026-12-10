import { encodeFunctionData, type Address, type Hex } from "viem";
import { HIP3, TIER2 } from "../spec/params.ts";
import { perpEngineAbi, erc20Abi } from "../chain/abi.ts";
import { onchainClubId } from "../markets/catalog.ts";
import { l1TypedData, approveBuilderFeeTypedData } from "../hl/signing.ts";
import { hcPx } from "../oracle/hypercore.ts";
import { TIER1_BUILDER_FEE } from "../config/index.ts";

/**
 * POST /v1/orders (B§10): "Tier 1 order built with our builder code, or a Tier 2 Elysium
 * transaction. The user signs." Nothing is signed or sent by the backend.
 */
export interface OrderRequest {
  tier: 1 | 2;
  clubId: string;
  side: "long" | "short";
  user: Address;
  /** Tier 2: USDC collateral (6 decimals, as a string); Tier 1: size in asset units */
  amount: string;
  leverage: number; // e.g. 2 for 2x
  /** Tier 1: limit price for an IOC order (slippage bound set by the client) */
  limitPx?: number;
}

export interface OrderEnv {
  isMainnet: boolean;
  builder?: Address;
  hcAssetIndex: (clubId: string) => number | undefined;
  elysium: { chainId: number; engine?: Address; usdc?: Address };
  /** CLBRStaking tier cut (bps) for this user: cuts the Tier-1 builder fee as it cuts the Tier-2 opening fee (N-063) */
  feeDiscountBps?: number;
  now?: () => number;
}

export class OrderError extends Error {}

/**
 * Tier-1 builder fee in tenths of a basis point (N-063): base 0.05% (f = 50), cut by the user's
 * CLBRStaking tier exactly like the Tier-2 opening fee (fee · (10000 − cut) / 10000, rounded down).
 * Never above the base, so the 0.05% approval always covers it.
 */
export function tier1BuilderFee(discountBps: number): number {
  const d = Math.min(Math.max(discountBps, 0), 10_000);
  return Math.floor((TIER1_BUILDER_FEE.tenthsBps * (10_000 - d)) / 10_000);
}

export const feePercent = (tenthsBps: number) => `${+(tenthsBps / 1000).toFixed(4)}%`;

export function buildOrder(req: OrderRequest, env: OrderEnv) {
  if (!(req.leverage > 0)) throw new OrderError("leverage must be positive");
  if (req.tier === 2) {
    // B§7: ≤ 2x on Tier 2
    if (req.leverage > TIER2.maxLeverage) throw new OrderError(`Tier 2 leverage is at most ${TIER2.maxLeverage}x`);
    if (!env.elysium.engine || !env.elysium.usdc) throw new OrderError("Elysium contracts not configured");
    const collateral = BigInt(req.amount);
    const lev1e2 = BigInt(Math.round(req.leverage * 100));
    return {
      tier: 2 as const,
      chainId: env.elysium.chainId,
      transactions: [
        { to: env.elysium.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [env.elysium.engine, collateral] }) as Hex, value: "0", note: "approve USDC collateral" },
        { to: env.elysium.engine, data: encodeFunctionData({ abi: perpEngineAbi, functionName: "open", args: [onchainClubId(req.clubId), req.side === "long", collateral, lev1e2] }) as Hex, value: "0", note: "open position" },
      ],
    };
  }
  // Tier 1: HIP-3 isolated only, ≤ 3x (B§6)
  if (req.leverage > HIP3.maxLeverage) throw new OrderError(`Tier 1 leverage is at most ${HIP3.maxLeverage}x`);
  if (!env.builder) throw new OrderError("builder address not configured (HL_BUILDER_ADDRESS)");
  const a = env.hcAssetIndex(req.clubId);
  if (a == null) throw new OrderError("club is not listed on HIP-3");
  if (!(req.limitPx && req.limitPx > 0)) throw new OrderError("limitPx required for Tier 1");
  const nonce = env.now?.() ?? Date.now();
  const discountBps = Math.min(Math.max(env.feeDiscountBps ?? 0, 0), 10_000);
  const builderFee = tier1BuilderFee(discountBps);
  const leverageAction = { type: "updateLeverage", asset: a, isCross: false, leverage: Math.floor(req.leverage) };
  const orderAction = {
    type: "order",
    orders: [{ a, b: req.side === "long", p: hcPx(req.limitPx), s: req.amount, r: false, t: { limit: { tif: "Ioc" } } }],
    grouping: "na",
    builder: { b: env.builder.toLowerCase(), f: builderFee },
  };
  return {
    tier: 1 as const,
    steps: [
      { action: leverageAction, nonce, typedData: l1TypedData(leverageAction, nonce, env.isMainnet), note: "isolated margin, leverage ≤ 3x" },
      { action: orderAction, nonce: nonce + 1, typedData: l1TypedData(orderAction, nonce + 1, env.isMainnet), note: "order with builder code" },
    ],
    // the user approves a maximum of exactly 0.05% for our builder address
    approveBuilderFee: approveBuilderFeeTypedData(env.builder, TIER1_BUILDER_FEE.percent, nonce, env.isMainnet),
    // shown to the user before signing
    // the user's actual fee, shown before signing
    builderFee: {
      builder: env.builder.toLowerCase(),
      tenthsBps: builderFee,
      bps: builderFee / 10,
      percent: feePercent(builderFee),
      base: { tenthsBps: TIER1_BUILDER_FEE.tenthsBps, percent: TIER1_BUILDER_FEE.percent },
      stakingDiscountBps: discountBps,
      approvedMax: TIER1_BUILDER_FEE.percent,
    },
  };
}
