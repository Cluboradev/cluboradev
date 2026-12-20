#!/usr/bin/env bun
/**
 * Copies the keys matching a pattern from one Redis to another, by type (works across Redis versions,
 * unlike DUMP/RESTORE), keeping each key's time to live (docs/HOSTING.md, "Moving the testnet worker").
 * Strings, hashes, lists, sets and sorted sets; anything else is reported and skipped. Each target key
 * is replaced.
 *
 *   bun scripts/redis-copy.ts redis://127.0.0.1:6379/0 redis://127.0.0.1:16390/1 'clubora:*'
 */
import Redis from "ioredis";

export async function copyKeys(from: Redis, to: Redis, pattern: string): Promise<{ copied: number; skipped: string[] }> {
  let cursor = "0";
  let copied = 0;
  const skipped: string[] = [];
  do {
    const [next, keys] = await from.scan(cursor, "MATCH", pattern, "COUNT", 500);
    cursor = next;
    if (!keys.length) continue;
    // one round trip for the types and lifetimes, one for the values, one for the writes
    const meta = (await keys.reduce((p, k) => p.type(k).pttl(k), from.pipeline()).exec())!.map(([, v]) => v);
    const read = from.pipeline();
    const types = keys.map((k, i) => {
      const type = meta[2 * i] as string;
      if (type === "string") read.getBuffer(k);
      else if (type === "hash") read.hgetallBuffer(k);
      else if (type === "list") read.lrangeBuffer(k, 0, -1);
      else if (type === "set") read.smembersBuffer(k);
      else if (type === "zset") read.zrangeBuffer(k, 0, -1, "WITHSCORES");
      else read.ping();
      return type;
    });
    const vals = (await read.exec())!.map(([, v]) => v);
    const w = to.multi();
    keys.forEach((k, i) => {
      const type = types[i]!;
      const ttl = meta[2 * i + 1] as number;
      const v = vals[i] as never;
      w.del(k);
      if (type === "string" && v !== null) w.set(k, v);
      else if (type === "hash" && Object.keys(v).length) w.hset(k, v);
      else if (type === "list" && (v as Buffer[]).length) w.rpush(k, ...(v as Buffer[]));
      else if (type === "set" && (v as Buffer[]).length) w.sadd(k, ...(v as Buffer[]));
      else if (type === "zset" && (v as Buffer[]).length) {
        const z = v as Buffer[];
        const args: (string | Buffer)[] = [];
        for (let j = 0; j < z.length; j += 2) args.push(z[j + 1]!.toString(), z[j]!);
        w.zadd(k, ...(args as [string, Buffer]));
      } else {
        if (!["string", "hash", "list", "set", "zset", "none"].includes(type)) skipped.push(`${k} (${type})`);
        return;
      }
      if (ttl > 0) w.pexpire(k, ttl);
      copied++;
    });
    await w.exec();
  } while (cursor !== "0");
  return { copied, skipped };
}

if (import.meta.main) {
  const [a, b, pattern] = process.argv.slice(2);
  if (!a || !b || !pattern) {
    console.error("usage: bun scripts/redis-copy.ts <from url> <to url> <pattern>");
    process.exit(2);
  }
  const from = new Redis(a, { lazyConnect: false, maxRetriesPerRequest: 2 });
  const to = new Redis(b, { lazyConnect: false, maxRetriesPerRequest: 2 });
  const r = await copyKeys(from, to, pattern);
  const n = (await to.keys(pattern)).length;
  console.log(`redis: copied ${r.copied} keys matching ${pattern}; the target now holds ${n}${r.skipped.length ? `; skipped ${r.skipped.join(", ")}` : ""}`);
  from.disconnect();
  to.disconnect();
}
