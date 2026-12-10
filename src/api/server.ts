import { loadConfig } from "../config/index.ts";
import { connect } from "../db/client.ts";
import { RedisKV } from "../infra/kv.ts";
import { ApiData } from "./data.ts";
import { createApp } from "./app.ts";
import { ScaleSchedule } from "../price/price-map.ts";
import { SOURCES } from "../services/worker.ts";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { leaguesReader } from "../services/leagues.ts";
import { assertNetwork } from "../config/networks.ts";

/** api process (B§1): `bun src/api/server.ts`. */
const cfg = loadConfig();
const { db } = connect(cfg.DATABASE_URL);
const kv = RedisKV.connect(cfg.REDIS_URL);
const hcAssets = new Map<string, number>(Object.entries(JSON.parse(process.env.HL_ASSET_INDEX ?? "{}")));
const pub = cfg.ELYSIUM_RPC_URL ? createPublicClient({ transport: http(cfg.ELYSIUM_RPC_URL) }) : undefined;
await assertNetwork(cfg, pub ? () => pub.getChainId() : undefined); // allowed chains only; RPC matches (N-084)
const stakingAddr = process.env.CLBR_STAKING as Address | undefined;
const leaguesAddr = process.env.FAN_LEAGUES as Address | undefined;
const { app } = createApp({
  leagues: pub && leaguesAddr ? leaguesReader(pub as never, leaguesAddr, kv) : undefined,
  feeDiscountBps:
    pub && stakingAddr
      ? async (user) => Number(await pub.readContract({ address: stakingAddr, abi: parseAbi(["function feeDiscountBps(address) view returns (uint256)"]), functionName: "feeDiscountBps", args: [user as Address] }))
      : undefined,
  data: new ApiData(db, SOURCES),
  kv,
  scales: new ScaleSchedule(() => []),
  geoBlocked: cfg.geoBlocked,
  orderEnv: {
    isMainnet: !cfg.HL_API_URL.includes("testnet"),
    builder: (cfg.HL_BUILDER_ADDRESS || undefined) as Address | undefined,
    hcAssetIndex: (c) => hcAssets.get(c),
    elysium: { chainId: cfg.ELYSIUM_CHAIN_ID, engine: (cfg.ELYSIUM_ENGINE || undefined) as Address | undefined, usdc: (cfg.ELYSIUM_USDC || undefined) as Address | undefined },
  },
});
Bun.serve({ port: cfg.API_PORT, fetch: app.fetch });
console.log(`clubora api on :${cfg.API_PORT}`);
