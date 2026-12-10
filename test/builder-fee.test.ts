import { describe, expect, test } from "bun:test";
import { TIER1_BUILDER_FEE, HL_PERPS_BUILDER_FEE_CAP_TENTHS_BPS } from "../src/config/index.ts";
import { buildOrder, tier1BuilderFee } from "../src/orders/build.ts";
import { createApp } from "../src/api/app.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";

/**
 * N-063: base Tier-1 builder fee 0.05% (f = 50); CLBRStaking tiers cut it like the Tier-2 opening
 * fee (O "staking cuts trading fees"); the approval is always a maximum of exactly 0.05%.
 */
const builder = "0x00000000000000000000000000000000000000B1" as const;
const env = { isMainnet: false, builder, hcAssetIndex: () => 110000, elysium: { chainId: 99801 }, now: () => 1_800_000_000_000 };
const req = { tier: 1 as const, clubId: "fb:arsenal", side: "long" as const, user: "0x0000000000000000000000000000000000000abc" as const, amount: "3", leverage: 3, limitPx: 120 };

describe("Tier-1 builder fee", () => {
  test("base is 0.05% (f = 50), within Hyperliquid's 0.1% perps cap", () => {
    expect(TIER1_BUILDER_FEE).toEqual({ tenthsBps: 50, bps: 5, percent: "0.05%" });
    expect(HL_PERPS_BUILDER_FEE_CAP_TENTHS_BPS).toBe(100);
    expect(TIER1_BUILDER_FEE.tenthsBps).toBeLessThanOrEqual(HL_PERPS_BUILDER_FEE_CAP_TENTHS_BPS);
  });

  test("non-stakers pay the base; staker tiers pay less, cut like the Tier-2 opening fee", () => {
    expect(tier1BuilderFee(0)).toBe(50);
    // fee · (10000 − cut) / 10000, rounded down: same formula as PerpEngine.openingFee
    expect(tier1BuilderFee(1_000)).toBe(45); // 10% tier
    expect(tier1BuilderFee(2_500)).toBe(37); // 25% tier (37.5 → 37)
    expect(tier1BuilderFee(10_000)).toBe(0);
  });

  test("never above 0.05% or the 0.1% cap, whatever the tier (including bad inputs)", () => {
    for (const d of [-500, 0, 1, 99, 1_000, 2_500, 5_000, 9_999, 10_000, 20_000]) {
      const f = tier1BuilderFee(d);
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThanOrEqual(TIER1_BUILDER_FEE.tenthsBps);
      expect(f).toBeLessThanOrEqual(HL_PERPS_BUILDER_FEE_CAP_TENTHS_BPS);
    }
  });

  test("order data shows each user's actual fee; the approval always asks for exactly 0.05%", () => {
    for (const [d, f, pct] of [[0, 50, "0.05%"], [1_000, 45, "0.045%"], [2_500, 37, "0.037%"]] as const) {
      const o = buildOrder(req, { ...env, feeDiscountBps: d }) as any;
      expect(o.steps[1].action.builder).toEqual({ b: builder.toLowerCase(), f });
      expect(o.builderFee).toMatchObject({ tenthsBps: f, percent: pct, stakingDiscountBps: d, base: { tenthsBps: 50, percent: "0.05%" }, approvedMax: "0.05%" });
      expect(o.approveBuilderFee.message.maxFeeRate).toBe("0.05%");
      expect(o.approveBuilderFee.action).toMatchObject({ type: "approveBuilderFee", maxFeeRate: "0.05%", builder });
    }
  });

  test("POST /v1/orders reads the user's tier and returns the cut fee", async () => {
    const { app } = createApp({ data: {} as never, kv: new MemoryKV(), scales: new ScaleSchedule(() => []), geoBlocked: [], orderEnv: env, feeDiscountBps: async (u) => (u === req.user ? 2_500 : 0) });
    const r = await app.request("/v1/orders", { method: "POST", body: JSON.stringify(req) });
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.steps[1].action.builder.f).toBe(37);
    expect(b.builderFee.percent).toBe("0.037%");
    expect(b.approveBuilderFee.message.maxFeeRate).toBe("0.05%");
    const other = (await (await app.request("/v1/orders", { method: "POST", body: JSON.stringify({ ...req, user: "0x0000000000000000000000000000000000000def" }) })).json()) as any;
    expect(other.steps[1].action.builder.f).toBe(50);
  });
});
