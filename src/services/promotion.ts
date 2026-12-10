import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clubs, promotions } from "../db/schema.ts";
import { DEPLOY, type Sport } from "../spec/params.ts";
import { onchainClubId, type Market } from "../markets/catalog.ts";
import { K } from "../indexer/elysium.ts";
import type { KV } from "../infra/kv.ts";
import { hip3Plan } from "../hip3/config.ts";
import { hip3Actions } from "../hl/client.ts";
import { hcPx } from "../oracle/hypercore.ts";

/**
 * Monthly promotion (B§2, O "Promotion"): the top Tier-2 market by 30-day volume, gated by a
 * stake vote (PromotionVotes), is bought into the next HIP-3 slot.
 *   1. candidate()   on the 1st of the month: highest 30-day traded notional among Tier-2 markets
 *   2. the operator opens the PromotionVotes round for it (on chain)
 *   3. record()      after the round ends: writes `promotions` (month, club, volume, vote %, auction price)
 *   4. slotPlan()    if passed: the registerAsset action for the next HIP-3 slot (the operator
 *                    buys it at the deploy auction) and the club's tier becomes 1 once listed.
 */
export async function volume30d(kv: KV, clubId: string, today: Date): Promise<number> {
  let v = 0;
  for (let i = 0; i < DEPLOY.promotionVolumeWindowDays; i++) {
    const d = new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    v += (await kv.zrevrange(K.volume(onchainClubId(clubId), d), 0, 0))[0]?.[1] ?? 0;
  }
  return v;
}

export async function topByVolume(kv: KV, markets: Market[], today: Date): Promise<{ clubId: string; volume30d: number } | null> {
  let best: { clubId: string; volume30d: number } | null = null;
  for (const m of markets) {
    const v = await volume30d(kv, m.clubId, today);
    if (v > 0 && (!best || v > best.volume30d || (v === best.volume30d && m.clubId < best.clubId))) best = { clubId: m.clubId, volume30d: v };
  }
  return best;
}

/** The volume-rule candidate: Tier-2 markets only. */
export function candidate(kv: KV, markets: Market[], today: Date) {
  return topByVolume(kv, markets.filter((m) => m.tier === 2), today);
}

/** O "Two tiers": the most-traded tennis player after 30 days joins the flagship board. */
export function tennisFlagship(kv: KV, markets: Market[], today: Date) {
  return topByVolume(kv, markets.filter((m) => m.sport === ("ten" satisfies Sport)), today);
}

export interface RoundOutcome {
  month: string;
  clubId: string;
  volume30d: number;
  votePct: number; // 0..100
  passed: boolean;
  auctionPxHype: number | null;
}

export async function record(db: Db, o: RoundOutcome) {
  await db.insert(promotions).values({ month: o.month, clubId: o.clubId, volume30d: String(o.volume30d), votePct: String(o.votePct), auctionPxHype: o.auctionPxHype == null ? null : String(o.auctionPxHype) });
}

export function slotPlan(dex: string, market: Market, truePx: number, currentBoard: number) {
  if (currentBoard >= DEPLOY.tier1MaxMarkets) throw new Error(`HIP-3 board is full (${DEPLOY.tier1MaxMarkets})`);
  const [asset] = hip3Plan([market], new Map([[market.clubId, truePx]]), (p) => hcPx(p));
  return { asset, action: hip3Actions.registerAsset(dex, asset!, null, null), note: "bought at the current deploy auction price; run by the operator" };
}

/** After listing on HIP-3, the club is Tier 1 (it stays on Elysium too, N-043). */
export async function markListed(db: Db, clubId: string, hcAsset: string) {
  await db.update(clubs).set({ tier: 1, hcAsset }).where(and(eq(clubs.id, clubId), eq(clubs.active, true)));
}
