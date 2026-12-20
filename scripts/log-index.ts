/**
 * Builds (or brings up to date) the log index the API reads wallet history from (src/indexer/logs.ts).
 * The worker keeps it current every 5 s; this is one pass, for a first build before the worker runs.
 *   bun --env-file=.env --env-file=.env.<chain> scripts/log-index.ts
 */
import { createPublicClient, http } from "viem";
import { loadConfig } from "../src/config/index.ts";
import { RedisKV } from "../src/infra/kv.ts";
import { deployFromBlock, deskAddresses, logIndexFor } from "../src/api/addresses.ts";
import { LK } from "../src/indexer/logs.ts";

const cfg = loadConfig();
const addr = deskAddresses(cfg);
if (!cfg.ELYSIUM_RPC_URL || !addr) throw new Error("no Elysium RPC or contract addresses for this chain");
const kv = RedisKV.connect(cfg.REDIS_URL);
const idx = logIndexFor(kv, createPublicClient({ transport: http(cfg.ELYSIUM_RPC_URL) }) as never, cfg.ELYSIUM_CHAIN_ID, addr, deployFromBlock(cfg));
const t = Date.now();
const n = await idx.sync();
console.log(`log index ${idx.stampValue.split(":")[0]}: ${n} new log(s), indexed to block ${await kv.get(LK.last)} in ${((Date.now() - t) / 1000).toFixed(1)} s`);
process.exit(0);
