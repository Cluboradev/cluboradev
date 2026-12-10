import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisKV, KVHolds, MemoryKV, type KV } from "../src/infra/kv.ts";

/** KV behaviour is identical on Redis (production) and in memory (tests). Local redis-server only. */
const PORT = 16_379;
const bin = Bun.which("redis-server") ?? `${process.env.HOME}/.local/bin/redis-server`;
const have = await Bun.file(bin).exists();
let proc: ReturnType<typeof Bun.spawn> | undefined;
let redis: RedisKV | undefined;

async function exercise(kv: KV) {
  await kv.set("a", "1");
  expect(await kv.get("a")).toBe("1");
  await kv.hset("h", "x", "1");
  await kv.hset("h", "y", "2");
  await kv.hdel("h", "x");
  expect(await kv.hgetall("h")).toEqual({ y: "2" });
  await kv.zincrby("z", 5, "w1");
  await kv.zincrby("z", 7, "w2");
  await kv.zincrby("z", 3, "w1");
  expect(await kv.zrevrange("z", 0, 9)).toEqual([["w1", 8], ["w2", 7]]);
  expect((await kv.keys("h")).sort()).toEqual(["h"]);
  const holds = new KVHolds(kv);
  await holds.set({ clubId: "fb:a", fixtureId: "f1", since: new Date(0), reason: "quorum disagreement" });
  expect(await holds.isHeld("fb:a")).toBe(true);
  expect(await holds.isHeld("fb:ab")).toBe(false);
  await holds.clear("fb:a", "f1");
  expect(await holds.isHeld("fb:a")).toBe(false);
}

describe("KV", () => {
  test("memory", async () => exercise(new MemoryKV()));
  describe.skipIf(!have)("redis", () => {
    beforeAll(async () => {
      proc = Bun.spawn([bin, "--port", String(PORT), "--save", "", "--appendonly", "no"], { stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 50; i++) {
        try {
          (await Bun.connect({ hostname: "127.0.0.1", port: PORT, socket: { data() {} } })).end();
          break;
        } catch {
          await Bun.sleep(100);
        }
      }
      redis = RedisKV.connect(`redis://127.0.0.1:${PORT}`);
      await redis.r.flushall();
    });
    afterAll(async () => {
      await redis?.r.quit();
      proc?.kill();
    });
    test("same behaviour on Redis", async () => exercise(redis!));
  });
});
