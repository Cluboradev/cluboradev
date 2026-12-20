import type { Address, PublicClient, Hex, Log } from "viem";
import { decodeEventLog } from "viem";
import { perpEngineAbi } from "../chain/abi.ts";
import type { KV } from "../infra/kv.ts";

/**
 * indexer (Elysium half, B§1): follows PerpEngine events and keeps, in KV (N-054):
 *   - open positions (for the liquidator keepers and share cards)
 *   - daily traded notional per market (30-day volume for monthly promotion, B§2)
 *   - season supporter leaderboard per club (O "a leaderboard of the biggest supporters per club")
 *   - realised PnL per wallet per season (fan leagues, O)
 * The chain is the source of truth; state is rebuilt from logs from the deployment block.
 */
export interface IndexedPosition {
  posId: string;
  owner: string;
  clubId: Hex; // on-chain id
  long: boolean;
  collateral: string; // USDC 1e6
  size: string;
  openedAt: number; // unix s
}

export const K = {
  lastBlock: "clubora:idx:ely:lastBlock",
  /** which deployment the index was built from: "<chainId>:<engine>:<fromBlock>" */
  deployment: "clubora:idx:ely:deployment",
  positions: "clubora:idx:ely:positions",
  volume: (onchainClub: string, day: string) => `clubora:vol:${onchainClub}:${day}`,
  volumeDay: (day: string) => `clubora:vol:day:${day}`,
  supporters: (onchainClub: string, season: string) => `clubora:sup:${onchainClub}:${season}`,
  pnl: (season: string) => `clubora:pnl:${season}`,
};

/** deletes every index key (INDEX_PREFIXES); the next sync rebuilds from the deployment block */
export async function clearIndex(kv: KV): Promise<number> {
  let n = 0;
  for (const p of INDEX_PREFIXES) for (const k of await kv.keys(p)) { await kv.del(k); n++; }
  return n;
}

/** Season label for leaderboards: the calendar year of the event (N-055). */
export const seasonOf = (unix: number) => String(new Date(unix * 1000).getUTCFullYear());

/** the index keys built from chain events (rebuilt together; the HyperCore trade cursors too, as they share volume keys) */
export const INDEX_PREFIXES = ["clubora:idx:ely:", "clubora:idx:hc:seen:", "clubora:pnl:", "clubora:sup:", "clubora:vol:"];

export class ElysiumIndexer {
  /** set when the last sync found the index built from another deployment and rebuilt it */
  lastRebuild: { was: string | null; now: string } | null = null;
  constructor(private kv: KV, private client: PublicClient, private engine: Address, private fromBlock: bigint) {}

  async stamp(): Promise<string> {
    return `${await this.client.getChainId()}:${this.engine.toLowerCase()}:${this.fromBlock}`;
  }

  /**
   * One index, one deployment (B§1: state is rebuilt from logs from the deployment block). If the
   * stored stamp is another deployment's, or the index has data but no stamp (built before stamps),
   * every index key is cleared and the index is rebuilt from this deployment's block.
   */
  async ensureDeployment(): Promise<boolean> {
    const now = await this.stamp();
    const was = await this.kv.get(K.deployment);
    if (was === now) return false;
    if (was === null && (await this.kv.get(K.lastBlock)) === null) {
      await this.kv.set(K.deployment, now);
      return false;
    }
    await clearIndex(this.kv);
    await this.kv.set(K.deployment, now);
    this.lastRebuild = { was, now };
    return true;
  }

  /** Applies one decoded event (pure state transition; used by tests too). */
  async apply(eventName: string, args: Record<string, unknown>, blockTime: number) {
    const day = new Date(blockTime * 1000).toISOString().slice(0, 10);
    const season = seasonOf(blockTime);
    if (eventName === "Opened") {
      const p: IndexedPosition = {
        posId: String(args.posId),
        owner: String(args.owner).toLowerCase(),
        clubId: args.clubId as Hex,
        long: Boolean(args.long),
        collateral: String(args.collateral),
        size: String(args.size),
        openedAt: blockTime,
      };
      await this.kv.hset(K.positions, p.posId, JSON.stringify(p));
      // traded notional as emitted by the engine (USDC 1e6)
      const traded = Number(args.notional ?? 0) / 1e6;
      await this.kv.zincrby(K.volume(p.clubId, day), traded, "notional");
      await this.kv.zincrby(K.volumeDay(day), traded, p.clubId);
      if (p.long) await this.kv.zincrby(K.supporters(p.clubId, season), traded, p.owner);
    } else if (eventName === "Closed" || eventName === "Liquidated") {
      const id = String(args.posId);
      const raw = (await this.kv.hgetall(K.positions))[id];
      if (!raw) return;
      const p = JSON.parse(raw) as IndexedPosition;
      const paid = eventName === "Closed" ? Number(args.paid) : Number(args.remaining) - Number(args.bounty);
      const pnl = (paid - Number(p.collateral)) / 1e6;
      await this.kv.zincrby(K.pnl(season), pnl, p.owner);
      await this.kv.hdel(K.positions, id);
    }
  }

  async openPositions(): Promise<IndexedPosition[]> {
    return Object.values(await this.kv.hgetall(K.positions)).map((v) => JSON.parse(v));
  }

  /** Pulls new logs since the last indexed block. */
  async sync(maxRange = 5_000n): Promise<number> {
    this.lastRebuild = null;
    await this.ensureDeployment();
    const head = await this.client.getBlockNumber();
    let from = BigInt((await this.kv.get(K.lastBlock)) ?? String(this.fromBlock - 1n)) + 1n;
    let n = 0;
    while (from <= head) {
      const to = from + maxRange - 1n < head ? from + maxRange - 1n : head;
      const logs = await this.client.getLogs({ address: this.engine, fromBlock: from, toBlock: to });
      const times = new Map<bigint, number>();
      for (const log of logs as Log[]) {
        let ev;
        try {
          ev = decodeEventLog({ abi: perpEngineAbi, data: log.data, topics: log.topics });
        } catch {
          continue;
        }
        const bn = log.blockNumber!;
        if (!times.has(bn)) times.set(bn, Number((await this.client.getBlock({ blockNumber: bn })).timestamp));
        await this.apply(ev.eventName, ev.args as Record<string, unknown>, times.get(bn)!);
        n++;
      }
      await this.kv.set(K.lastBlock, String(to));
      from = to + 1n;
    }
    return n;
  }

  /** 30-day traded notional per market (B§2 promotion). */
  async volume30d(onchainClub: string, today: Date): Promise<number> {
    let v = 0;
    for (let i = 0; i < 30; i++) {
      const d = new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10);
      const z = await this.kv.zrevrange(K.volume(onchainClub, d), 0, 0);
      v += z[0]?.[1] ?? 0;
    }
    return v;
  }
}
