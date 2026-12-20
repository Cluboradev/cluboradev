import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import { MemoryKV } from "../src/infra/kv.ts";
import { Alerter } from "../src/alerts/alerter.ts";
import { checkFeeRouting, LIMITS } from "../src/alerts/checks.ts";
import { feeRoutingPass, feeRouterAbi, FEE_ROUTING_DAY_KEY } from "../src/keepers/fee-router.ts";

const router = "0x2f7173a7e82a520ffedc4c3a8290c8f554468532" as const;
const usdc = "0xf68756ec57e91d4811fed44d946e14c0e4071fb6" as const;
const at = new Date("2026-12-12T10:00:00Z");
function chain(balance: bigint, status: "success" | "reverted" = "success") {
  const sent: string[] = [];
  const o = 528_000n, t = 66_000n, r = 33_000n, b = 33_000n;
  const log = { address: router, topics: encodeEventTopics({ abi: feeRouterAbi, eventName: "Distributed" }), data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [balance, o, t, r, b]) };
  return {
    sent,
    publicClient: { readContract: async () => balance, waitForTransactionReceipt: async () => ({ status, logs: [log] }) } as never,
    sender: { send: async (tx: { data: string }) => (sent.push(tx.data), "0xabc" as const) },
  };
}

describe("fee routing keeper (Overview 'Token: Fee routing', N-077)", () => {
  test("once a day: distribute() is sent, the 80/10/5/5 split is read from the event", async () => {
    const kv = new MemoryKV(), c = chain(660_000n);
    const r = await feeRoutingPass({ kv, ...c, router, usdc, dryRun: false, now: at });
    expect(r.status).toBe("sent");
    expect(c.sent[0]!.slice(0, 10)).toBe("0xe4fc6b6d"); // distribute()
    expect(r.routed).toMatchObject({ total: 660_000n, operations: 528_000n, treasury: 66_000n, rebates: 33_000n, buyback: 33_000n });
    expect(await kv.get(FEE_ROUTING_DAY_KEY)).toBe("2026-12-12");
    expect((await feeRoutingPass({ kv, ...c, router, usdc, dryRun: false, now: at })).status).toBe("done-today");
    expect(c.sent).toHaveLength(1);
  });
  test("nothing held: no transaction; dry run: nothing sent; a revert throws and the day stays open", async () => {
    const kv = new MemoryKV();
    const e = chain(0n);
    expect((await feeRoutingPass({ kv, ...e, router, usdc, dryRun: false, now: at })).status).toBe("empty");
    expect(e.sent).toHaveLength(0);
    const d = chain(5n);
    expect((await feeRoutingPass({ kv: new MemoryKV(), ...d, router, usdc, dryRun: true, now: at })).status).toBe("dry-run");
    expect(d.sent).toHaveLength(0);
    const kv2 = new MemoryKV(), bad = chain(5n, "reverted");
    await expect(feeRoutingPass({ kv: kv2, ...bad, router, usdc, dryRun: false, now: at })).rejects.toThrow(/reverted/);
    expect(await kv2.get(FEE_ROUTING_DAY_KEY)).toBeNull();
  });
  test("fee-routing-failing after 3 failures in a row, cleared when sent", async () => {
    const posts: string[] = [];
    const al = new Alerter({ kv: new MemoryKV(), chainId: 46630, source: "worker", now: () => 1, log: () => {}, send: async (t) => void posts.push(t) });
    for (let i = 0; i < LIMITS.keeperFailsInRow; i++) await checkFeeRouting(al, false, "nonce too low");
    await checkFeeRouting(al, true);
    await al.flush();
    expect(posts[0]).toContain("fee-routing-failing");
    expect(posts[1]).toContain("CLEARED · fee-routing-failing");
  });
});
