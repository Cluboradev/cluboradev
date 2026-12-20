import { existsSync, readFileSync } from "node:fs";
import type { Address, PublicClient } from "viem";
import type { Config } from "../config/index.ts";
import type { KV } from "../infra/kv.ts";
import { LogIndex } from "../indexer/logs.ts";
import type { DeskAddresses } from "./desk.ts";

/** the deployment record of this chain (contracts/deployments/<chain>.json), or {} */
function record(chainId: number): { contracts?: Record<string, string>; blocks?: { indexFrom?: number } } {
  const file = new URL(`../../contracts/deployments/${chainId}.json`, import.meta.url);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

/** contract addresses: the env first, then the deployment record of this chain (the API and the worker read the same) */
export function deskAddresses(cfg: Config, env: Record<string, string | undefined> = process.env): DeskAddresses | undefined {
  const c = record(cfg.ELYSIUM_CHAIN_ID).contracts ?? {};
  const a = (v: string | undefined, key: string) => ((v || c[key] || undefined) as Address | undefined);
  const oracle = a(cfg.ELYSIUM_ORACLE, "clubOracle"), engine = a(cfg.ELYSIUM_ENGINE, "perpEngine"), pool = a(cfg.ELYSIUM_POOL, "liquidityPool"), usdc = a(cfg.ELYSIUM_USDC, "usdc");
  if (!oracle || !engine || !pool || !usdc) return undefined;
  return { oracle, engine, pool, usdc, clbr: a(env.CLBR_TOKEN, "clbrToken"), staking: a(env.CLBR_STAKING, "clbrStaking"), votes: a(env.PROMOTION_VOTES, "promotionVotes"), leagues: a(env.FAN_LEAGUES, "fanLeagues"), timelock: a(env.TIMELOCK, "timelock") };
}

/** the first block of the deployment: ELYSIUM_FROM_BLOCK, else the record's indexFrom */
export function deployFromBlock(cfg: Config, env: Record<string, string | undefined> = process.env): bigint {
  return BigInt(env.ELYSIUM_FROM_BLOCK || record(cfg.ELYSIUM_CHAIN_ID).blocks?.indexFrom || 0);
}

/** the log index of the contracts a wallet's history comes from (src/indexer/logs.ts) */
export function logIndexFor(kv: KV, client: PublicClient, chainId: number, a: DeskAddresses, fromBlock: bigint): LogIndex {
  return new LogIndex(kv, client, chainId, [a.engine, a.pool, a.staking, a.votes, a.leagues], fromBlock);
}
