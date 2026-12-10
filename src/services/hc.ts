import { accountFor } from "../keys/keystore.ts";
import { loadConfig } from "../config/index.ts";
import { connect } from "../db/client.ts";
import { RedisKV, type KV } from "../infra/kv.ts";
import { ApiData } from "../api/data.ts";
import { Publisher } from "../oracle/publisher.ts";
import { HyperCoreOracleClient, HaltGuard, HC_PUSH_INTERVAL_MS } from "../oracle/hypercore.ts";
import { HyperliquidClient, Hip3Deployer } from "../hl/client.ts";
import { K, seasonOf } from "../indexer/elysium.ts";
import { onchainClubId } from "../markets/catalog.ts";

/**
 * hc process (B§1): oracle-pusher-hc every 3 s for the Tier-1 dex, halt-guard, and the HyperCore
 * half of the indexer (public trades of our assets → 30-day volume and supporter leaderboards).
 * Halts are kept in Redis (`clubora:halts`) so the pusher and the halt command agree.
 */
export const HALTS = "clubora:halts";

export async function haltedClubs(kv: KV): Promise<Set<string>> {
  return new Set(Object.keys(await kv.hgetall(HALTS)));
}

/** Tier-1 coins from env HL_ASSETS: {"fb:arsenal":"ARS", ...} */
export function assetsFromEnv(): Map<string, string> {
  return new Map(Object.entries(JSON.parse(process.env.HL_ASSETS ?? "{}")));
}

export async function indexHyperCoreTrades(kv: KV, client: HyperliquidClient, dex: string, assets: Map<string, string>) {
  let n = 0;
  for (const [clubId, coin] of assets) {
    const trades = await client.recentTrades(`${dex}:${coin}`);
    for (const t of trades) {
      const seenKey = `clubora:idx:hc:seen:${coin}`;
      const last = Number((await kv.get(seenKey)) ?? 0);
      if (t.time <= last) continue;
      const notional = Number(t.px) * Number(t.sz);
      const day = new Date(t.time).toISOString().slice(0, 10);
      const id = onchainClubId(clubId);
      await kv.zincrby(K.volume(id, day), notional, "notional");
      await kv.zincrby(K.volumeDay(day), notional, id);
      if (t.users) await kv.zincrby(K.supporters(id, seasonOf(Math.floor(t.time / 1000))), notional, t.users[0].toLowerCase()); // buyer
      await kv.set(seenKey, String(t.time));
      n++;
    }
  }
  return n;
}

if (import.meta.main) {
  const cfg = loadConfig();
  const { db } = connect(cfg.DATABASE_URL);
  const kv = RedisKV.connect(cfg.REDIS_URL);
  const data = new ApiData(db, {} as never);
  const updater = await accountFor("HL_ORACLE_UPDATER");
  const client = new HyperliquidClient(cfg.HL_API_URL, updater);
  const assets = assetsFromEnv();
  const dry = cfg.DRY_RUN === "1" || !updater;
  const publisher = new Publisher({
    venue: "hc",
    client: new HyperCoreOracleClient(new Hip3Deployer(client, cfg.HL_DEX), (c) => assets.get(c), dry),
    store: { lastPublished: (v) => data.lastPublished(v), record: (r) => data.recordPushes(r) },
    truth: () => data.truePrices(),
    clubs: async () => [...assets.keys()],
    halted: () => haltedClubs(kv),
  });
  setInterval(() => publisher.step().catch((e) => console.error("[oracle-pusher-hc]", (e as Error).message)), HC_PUSH_INTERVAL_MS);
  setInterval(() => indexHyperCoreTrades(kv, client, cfg.HL_DEX, assets).catch((e) => console.error("[indexer-hc]", (e as Error).message)), 10_000);
  console.log(`clubora hc running (dry-run: ${dry}, ${assets.size} assets)`);
}

export { HaltGuard };
