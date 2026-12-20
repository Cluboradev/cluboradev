import { describe, expect, test } from "bun:test";
import type { Hex } from "viem";
import { MemoryKV } from "../src/infra/kv.ts";
import { WINDOWS_KEY, queueWindows, windowPass } from "../src/keepers/window-keeper.ts";

/** every openWindow lands: queued at full time, sent until its receipt says so (N-106) */
describe("window keeper queue", () => {
  const pool = "0x00000000000000000000000000000000000000bb";
  const setup = () => {
    const kv = new MemoryKV();
    let n = 0;
    const receipts = new Map<Hex, "success" | "reverted">();
    const inFlight = new Set<Hex>();
    let refuse: string | undefined;
    let reverts = 0;
    const sender = {
      sendMany: async (txs: unknown[]) =>
        txs.map(() => {
          if (refuse) return { error: refuse };
          const hash = `0x${(++n).toString(16).padStart(64, "0")}` as Hex;
          receipts.set(hash, reverts-- > 0 ? "reverted" : "success");
          return { hash, nonce: n };
        }),
    };
    const pc = {
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (inFlight.has(hash)) throw new Error("timed out waiting for the receipt");
        return { status: receipts.get(hash)! };
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => (inFlight.has(hash) ? null : receipts.has(hash) ? { status: receipts.get(hash)! } : null),
      getTransaction: async ({ hash }: { hash: Hex }) => (inFlight.has(hash) ? { hash } : null),
    };
    const pass = (nowS: number) => windowPass({ kv, sender, estimate: async () => 80_000n, publicClient: pc as never, pool, nowS, dryRun: false, log: () => {} });
    return { kv, pass, set: { refuse: (m?: string) => (refuse = m), revertNext: (k: number) => (reverts = k), inFlight }, sent: () => n };
  };

  test("full time queues both clubs; both land and leave the queue", async () => {
    const t = setup();
    await queueWindows(t.kv, "nba:reg:2026-12-10:clippers:rockets", ["nba:clippers", "nba:rockets"], 1000 + 900);
    const r = await t.pass(1000);
    expect(r.opened.sort()).toEqual(["nba:clippers", "nba:rockets"]);
    expect(await t.kv.hgetall(WINDOWS_KEY)).toEqual({});
  });

  test("a refused send or a reverted openWindow stays queued and lands on a later pass", async () => {
    const t = setup();
    await queueWindows(t.kv, "f1", ["a", "b"], 2000);
    t.set.refuse("nonce too low");
    expect((await t.pass(1000)).failed.sort()).toEqual(["a", "b"]);
    t.set.refuse(undefined);
    t.set.revertNext(1);
    const r2 = await t.pass(1010);
    expect(r2.opened.length + r2.failed.length).toBe(2);
    expect(r2.failed).toHaveLength(1);
    const r3 = await t.pass(1020);
    expect(r3.opened).toHaveLength(1);
    expect(await t.kv.hgetall(WINDOWS_KEY)).toEqual({});
  });

  test("a send whose receipt is late is not sent twice; it leaves the queue when it lands", async () => {
    const t = setup();
    await queueWindows(t.kv, "f1", ["a"], 2000);
    t.set.inFlight.add(`0x${(1).toString(16).padStart(64, "0")}`);
    expect((await t.pass(1000)).failed).toEqual(["a"]);
    expect(t.sent()).toBe(1);
    await t.pass(1010); // still in flight: not sent again
    expect(t.sent()).toBe(1);
    t.set.inFlight.clear();
    expect((await t.pass(1020)).opened).toEqual(["a"]);
    expect(t.sent()).toBe(1);
  });

  test("a window whose end time has passed is dropped with an error line", async () => {
    const t = setup();
    await queueWindows(t.kv, "f1", ["a"], 1010);
    expect((await t.pass(1000)).dropped).toEqual(["a"]);
    expect(t.sent()).toBe(0);
  });

  test("a full window list (TooManyWindows) sends prune(128); the window stays queued and lands next pass", async () => {
    const kv = new MemoryKV();
    const sent: string[] = [];
    let full = true;
    let n = 0;
    const sender = {
      sendMany: async (txs: { data: Hex }[]) =>
        txs.map((t) => {
          sent.push(t.data.slice(0, 10));
          return { hash: `0x${(++n).toString(16).padStart(64, "0")}` as Hex, nonce: n };
        }),
    };
    const pc = { waitForTransactionReceipt: async () => ({ status: "success" }), getTransactionReceipt: async () => null, getTransaction: async () => null };
    const pruneSel = "0x" + (await import("viem")).toFunctionSelector("prune(uint256)").slice(2);
    const estimate = async (tx: { data: Hex }) => {
      if (full && !tx.data.startsWith(pruneSel)) throw new Error("execution reverted: TooManyWindows()");
      return 80_000n;
    };
    const pass = (nowS: number) => windowPass({ kv, sender, estimate, publicClient: pc as never, pool, nowS, dryRun: false, log: () => {} });
    await queueWindows(kv, "f1", ["a"], 2000);
    const r1 = await pass(1000);
    expect(r1.failed).toEqual(["a"]);
    expect(sent).toEqual([pruneSel]);
    full = false;
    const r2 = await pass(1010);
    expect(r2.opened).toEqual(["a"]);
    expect(await kv.hgetall(WINDOWS_KEY)).toEqual({});
  });
});
