import type { KV } from "../infra/kv.ts";
import { HaltGuard } from "../oracle/hypercore.ts";
import type { HyperliquidClient } from "../hl/client.ts";
import { K, seasonOf } from "../indexer/elysium.ts";
import { onchainClubId } from "../markets/catalog.ts";

/**
 * HyperCore helpers (B§1): halts and the HyperCore half of the indexer (public trades of our assets
 * → 30-day volume and supporter leaderboards). The worker runs both (parts "hc pusher", "hc indexer").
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
  // the HIP-3 push and the HyperCore indexer run in the worker now (docs/HIP3.md), so there is one pusher
  console.error("bun src/services/hc.ts is retired: the worker's \"hc pusher\" and \"hc indexer\" parts do this (HL_DEX in .env)");
  process.exit(1);
}

export { HaltGuard };
