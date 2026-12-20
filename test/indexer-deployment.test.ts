import { describe, expect, test } from "bun:test";
import { MemoryKV } from "../src/infra/kv.ts";
import { ElysiumIndexer, K, clearIndex } from "../src/indexer/elysium.ts";

const client = (chainId = 46630) => ({ getChainId: async () => chainId, getBlockNumber: async () => 100n, getLogs: async () => [], getBlock: async () => ({ timestamp: 0n }) }) as never;
const ENGINE = "0x022065dda013e11fc2154404abdf418be1dcd98c";

describe("indexer: one index, one deployment (B§1)", () => {
  test("a fresh index is stamped and kept", async () => {
    const kv = new MemoryKV();
    const idx = new ElysiumIndexer(kv, client(), ENGINE, 50n);
    await idx.sync();
    expect(await kv.get(K.deployment)).toBe(`46630:${ENGINE}:50`);
    expect(idx.lastRebuild).toBeNull();
    expect(await kv.get(K.lastBlock)).toBe("100");
  });
  test("an unstamped index with data, or another deployment's, is cleared and rebuilt from the deployment block", async () => {
    for (const stamp of [null, "46630:0xold:10"]) {
      const kv = new MemoryKV();
      if (stamp) await kv.set(K.deployment, stamp);
      await kv.set(K.lastBlock, "90");
      await kv.zincrby(K.pnl("2026"), -488.97, "0x5c55");
      await kv.hset(K.positions, "7", "{}");
      await kv.zincrby(K.volume("0xclub", "2026-12-01"), 5, "notional");
      const idx = new ElysiumIndexer(kv, client(), ENGINE, 50n);
      await idx.sync();
      expect(idx.lastRebuild).toEqual({ was: stamp, now: `46630:${ENGINE}:50` });
      expect(await kv.zrevrange(K.pnl("2026"), 0, -1)).toEqual([]);
      expect(await kv.hgetall(K.positions)).toEqual({});
      expect(await kv.zrevrange(K.volume("0xclub", "2026-12-01"), 0, -1)).toEqual([]);
      expect(await kv.get(K.deployment)).toBe(`46630:${ENGINE}:50`);
      expect(await kv.get(K.lastBlock)).toBe("100");
    }
  });
  test("the same deployment is left alone; clearIndex touches only index keys", async () => {
    const kv = new MemoryKV();
    await kv.set(K.deployment, `46630:${ENGINE}:50`);
    await kv.set(K.lastBlock, "90");
    await kv.zincrby(K.pnl("2026"), 1, "0xa");
    await kv.set("clubora:alerts:open", "keep");
    const idx = new ElysiumIndexer(kv, client(), ENGINE, 50n);
    await idx.sync();
    expect(idx.lastRebuild).toBeNull();
    expect((await kv.zrevrange(K.pnl("2026"), 0, -1)).length).toBe(1);
    await clearIndex(kv);
    expect(await kv.get("clubora:alerts:open")).toBe("keep");
    expect(await kv.get(K.lastBlock)).toBeNull();
  });
});
