import Redis from "ioredis";

/**
 * Key-value state outside the B§9 tables (HOLD, halts, indexer state, live banners): Redis in
 * production, memory in tests (N-020, N-054).
 */
export interface KV {
  get(k: string): Promise<string | null>;
  set(k: string, v: string, ttlSec?: number): Promise<void>;
  del(k: string): Promise<void>;
  hset(k: string, f: string, v: string): Promise<void>;
  hdel(k: string, f: string): Promise<void>;
  hgetall(k: string): Promise<Record<string, string>>;
  zincrby(k: string, by: number, member: string): Promise<number>;
  zrevrange(k: string, start: number, stop: number): Promise<[string, number][]>;
  keys(prefix: string): Promise<string[]>;
}

export class MemoryKV implements KV {
  s = new Map<string, string>();
  h = new Map<string, Map<string, string>>();
  z = new Map<string, Map<string, number>>();
  async get(k: string) {
    return this.s.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.s.set(k, v);
  }
  async del(k: string) {
    this.s.delete(k);
    this.h.delete(k);
    this.z.delete(k);
  }
  async hset(k: string, f: string, v: string) {
    if (!this.h.has(k)) this.h.set(k, new Map());
    this.h.get(k)!.set(f, v);
  }
  async hdel(k: string, f: string) {
    this.h.get(k)?.delete(f);
  }
  async hgetall(k: string) {
    return Object.fromEntries(this.h.get(k) ?? []);
  }
  async zincrby(k: string, by: number, m: string) {
    if (!this.z.has(k)) this.z.set(k, new Map());
    const z = this.z.get(k)!;
    z.set(m, (z.get(m) ?? 0) + by);
    return z.get(m)!;
  }
  async zrevrange(k: string, start: number, stop: number) {
    const arr = [...(this.z.get(k) ?? [])].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return arr.slice(start, stop < 0 ? undefined : stop + 1);
  }
  async keys(prefix: string) {
    return [...new Set([...this.s.keys(), ...this.h.keys(), ...this.z.keys()])].filter((k) => k.startsWith(prefix));
  }
}

export class RedisKV implements KV {
  constructor(readonly r: Redis) {}
  static connect(url: string) {
    return new RedisKV(new Redis(url, { maxRetriesPerRequest: null }));
  }
  async get(k: string) {
    return this.r.get(k);
  }
  async set(k: string, v: string, ttl?: number) {
    if (ttl) await this.r.set(k, v, "EX", ttl);
    else await this.r.set(k, v);
  }
  async del(k: string) {
    await this.r.del(k);
  }
  async hset(k: string, f: string, v: string) {
    await this.r.hset(k, f, v);
  }
  async hdel(k: string, f: string) {
    await this.r.hdel(k, f);
  }
  async hgetall(k: string) {
    return this.r.hgetall(k);
  }
  async zincrby(k: string, by: number, m: string) {
    return Number(await this.r.zincrby(k, by, m));
  }
  async zrevrange(k: string, start: number, stop: number) {
    const flat = await this.r.zrevrange(k, start, stop, "WITHSCORES");
    const out: [string, number][] = [];
    for (let i = 0; i < flat.length; i += 2) out.push([flat[i]!, Number(flat[i + 1])]);
    return out;
  }
  async keys(prefix: string) {
    const out: string[] = [];
    let cursor = "0";
    do {
      const [c, ks] = await this.r.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 500);
      cursor = c;
      out.push(...ks);
    } while (cursor !== "0");
    return out;
  }
}

/** HOLD registry on KV (one hash: club|fixture → record). */
import type { HoldRegistry, HoldRecord } from "../pipeline/holds.ts";
export class KVHolds implements HoldRegistry {
  constructor(private kv: KV, private key = "clubora:holds") {}
  async set(h: HoldRecord) {
    await this.kv.hset(this.key, `${h.clubId}|${h.fixtureId}`, JSON.stringify(h));
  }
  async clear(c: string, f: string) {
    await this.kv.hdel(this.key, `${c}|${f}`);
  }
  async isHeld(c: string) {
    return Object.keys(await this.kv.hgetall(this.key)).some((k) => k.startsWith(`${c}|`));
  }
  async list() {
    return Object.values(await this.kv.hgetall(this.key)).map((v) => {
      const o = JSON.parse(v);
      return { ...o, since: new Date(o.since) } as HoldRecord;
    });
  }
}
