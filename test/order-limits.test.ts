import { describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import { buildOrder, OrderError } from "../src/orders/build.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";

// Review L-22: a Tier 2 amount or position id above 2^256 - 1 passed the whole-number check and made the
// encoder throw a plain error, which the API answered with 500. Now it is an OrderError, answered with 400.

const env = { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 46630, engine: "0x1111111111111111111111111111111111111111", usdc: "0x2222222222222222222222222222222222222222" } } as never;
const user = "0x3333333333333333333333333333333333333333";
const open = (amount: string) => ({ tier: 2, clubId: "fb:arsenal", side: "long", user, leverage: 2, amount }) as never;
const close = (posId: string) => ({ tier: 2, action: "close", user, posId }) as never;
const MAX = (2n ** 256n - 1n).toString();
const OVER = (2n ** 256n).toString();
const errOf = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e;
  }
};

describe("Tier 2 numbers past uint256 (L-22)", () => {
  test("amount 2^256 is an OrderError", () => {
    expect(errOf(() => buildOrder(open(OVER), env))).toBeInstanceOf(OrderError);
    expect(errOf(() => buildOrder(open("9".repeat(100)), env))).toBeInstanceOf(OrderError);
  });
  test("posId 2^256 is an OrderError", () => {
    expect(errOf(() => buildOrder(close(OVER), env))).toBeInstanceOf(OrderError);
  });
  test("2^256 - 1 still builds (the largest the contract takes)", () => {
    expect(buildOrder(open(MAX), env).tier).toBe(2);
    expect(buildOrder(close(MAX), env).tier).toBe(2);
  });

  test("POST /v1/orders answers 400 with a clear message, not 500", async () => {
    const { app } = createApp({ data: {} as never, kv: new MemoryKV(), scales: new ScaleSchedule(() => []), geoBlocked: [], orderEnv: env });
    for (const body of [open(OVER), close(OVER)]) {
      const r = await app.request("/v1/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(r.status).toBe(400);
      expect(JSON.stringify(await r.json())).toContain("too large");
    }
  });
});
