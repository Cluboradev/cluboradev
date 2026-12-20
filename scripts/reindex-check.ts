/**
 * Indexer check (B§1): rebuilds the index from chain in memory, from this deployment's block, and
 * compares it with the index in Redis: open positions and every season's PnL per wallet.
 *   bun --env-file=.env --env-file=.env.46630 scripts/reindex-check.ts           compare only
 *   bun --env-file=.env --env-file=.env.46630 scripts/reindex-check.ts --reset   clear the Redis index
 *     (stamped with this deployment); the worker's next sync rebuilds it from the deployment block
 */
import { createPublicClient, http, type Address } from "viem";
import { MemoryKV, RedisKV, type KV } from "../src/infra/kv.ts";
import { ElysiumIndexer, K, clearIndex } from "../src/indexer/elysium.ts";

export async function indexState(kv: KV) {
  const seasons = (await kv.keys("clubora:pnl:")).map((k) => k.split(":").pop()!).sort();
  const pnl: Record<string, Record<string, number>> = {};
  for (const s of seasons) pnl[s] = Object.fromEntries((await kv.zrevrange(K.pnl(s), 0, -1)).map(([w, v]) => [w, Math.round(v * 1e6) / 1e6]));
  return { positions: Object.keys(await kv.hgetall(K.positions)).sort(), pnl };
}

export function compareState(a: Awaited<ReturnType<typeof indexState>>, b: Awaited<ReturnType<typeof indexState>>): string[] {
  const out: string[] = [];
  if (a.positions.join() !== b.positions.join()) out.push(`open positions: index ${a.positions.length}, chain ${b.positions.length}`);
  for (const s of new Set([...Object.keys(a.pnl), ...Object.keys(b.pnl)])) {
    for (const w of new Set([...Object.keys(a.pnl[s] ?? {}), ...Object.keys(b.pnl[s] ?? {})])) {
      const x = a.pnl[s]?.[w] ?? 0, y = b.pnl[s]?.[w] ?? 0;
      if (Math.abs(x - y) > 1e-6) out.push(`${s} PnL ${w}: index ${x.toFixed(2)}, chain ${y.toFixed(2)}`);
    }
  }
  return out;
}

if (import.meta.main) {
  const client = createPublicClient({ transport: http(process.env.ELYSIUM_RPC_URL!) });
  const engine = process.env.ELYSIUM_ENGINE as Address, from = BigInt(process.env.ELYSIUM_FROM_BLOCK ?? "0");
  const redis = RedisKV.connect(process.env.REDIS_URL!);
  const live = new ElysiumIndexer(redis, client as never, engine, from);
  if (process.argv.includes("--reset")) {
    const n = await clearIndex(redis);
    await redis.set(K.deployment, await live.stamp());
    console.log(`cleared ${n} index keys; stamped ${await live.stamp()}; the worker's next sync rebuilds from block ${from}`);
  } else {
    const mem = new MemoryKV();
    await new ElysiumIndexer(mem, client as never, engine, from).sync();
    const diff = compareState(await indexState(redis), await indexState(mem));
    console.log(`index stamp: ${(await redis.get(K.deployment)) ?? "none"} (this deployment: ${await live.stamp()})`);
    console.log(diff.length ? `FAIL  ${diff.length} difference(s):\n  ${diff.slice(0, 20).join("\n  ")}` : "PASS  the index equals a rebuild from chain");
    process.exitCode = diff.length ? 1 : 0;
  }
  await redis.r.quit();
}
