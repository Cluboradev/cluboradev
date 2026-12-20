import { readHip3Deployment } from "../services/hip3-part.ts";
import { Tier1Reader } from "./tier1.ts";
import { HyperliquidClient } from "../hl/client.ts";
import { hip3On, loadConfig } from "../config/index.ts";
import { connect } from "../db/client.ts";
import { RedisKV } from "../infra/kv.ts";
import { ApiData } from "./data.ts";
import { createApp, defaultClientKey, proxiedClientKey } from "./app.ts";
import { ScaleSchedule } from "../price/price-map.ts";
import { SOURCES } from "../services/worker.ts";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { leaguesReader } from "../services/leagues.ts";
import { assertNetwork } from "../config/networks.ts";
import { buildInfo } from "../infra/build.ts";
import { addGasLimits } from "../orders/gas.ts";
import { DeskReader } from "./desk.ts";
import { deployFromBlock, deskAddresses, logIndexFor } from "./addresses.ts";
import { networkFor } from "../config/networks.ts";
import { alerterFromEnv } from "../alerts/alerter.ts";
import { ApiErrors, checkWorkerBeat } from "../alerts/checks.ts";
import { loop } from "../services/keyed-parts.ts";
import { WORKER_BEAT_KEY } from "../services/worker.ts";

/** api process (B§1): `bun src/api/server.ts`. */
const cfg = loadConfig();
const { db } = connect(cfg.DATABASE_URL);
const kv = RedisKV.connect(cfg.REDIS_URL);
// Tier 1: the flagships' dexes and asset ids from the HIP-3 deployment record (docs/HIP3.md)
// V1 (N-129): HIP3_ROUTE unset = Tier 1 off, so the flagships show "coming" whatever records exist
const hip3Rec = hip3On(cfg) ? readHip3Deployment(cfg.HL_API_URL.includes("testnet") ? "testnet" : "mainnet") : undefined;
const tier1 = new Tier1Reader(new HyperliquidClient(cfg.HL_API_URL), hip3Rec);
const hcAssets = new Map<string, number>(hip3Rec ? hip3Rec.assets.map((a) => [a.clubId, a.assetId]) : hip3On(cfg) ? Object.entries(JSON.parse(process.env.HL_ASSET_INDEX ?? "{}")) : []);
const pub = cfg.ELYSIUM_RPC_URL ? createPublicClient({ transport: http(cfg.ELYSIUM_RPC_URL) }) : undefined;
await assertNetwork(cfg, pub ? () => pub.getChainId() : undefined); // allowed chains only; RPC matches (N-084)
const stakingAddr = process.env.CLBR_STAKING as Address | undefined;
const leaguesAddr = process.env.FAN_LEAGUES as Address | undefined;
const build = buildInfo();
const deskAddr = deskAddresses(cfg);
const fromBlock = deployFromBlock(cfg);
const logIndex = pub && deskAddr ? logIndexFor(kv, pub as never, cfg.ELYSIUM_CHAIN_ID, deskAddr, fromBlock) : undefined;
const desk = pub && deskAddr ? new DeskReader({ db, kv, client: pub as never, chainId: cfg.ELYSIUM_CHAIN_ID, addr: deskAddr, fromBlock, logIndex, testMarkets: networkFor(cfg.ELYSIUM_CHAIN_ID).testOnly, tier1Live: tier1.live }) : undefined;
// the first board load reads every club's chain state: done at start, not on the first visitor's request
desk?.board().catch((e) => console.error("[desk] first board load:", (e as Error).message));
const { app } = createApp({
  build,
  desk,
  // the trusted edge's country header (e.g. cf-ipcountry); unset when nothing sits in front (N-119)
  geoHeader: process.env.GEO_COUNTRY_HEADER || undefined,
  tier1,
  leagues: pub && leaguesAddr ? leaguesReader(pub as never, leaguesAddr, kv) : undefined,
  feeDiscountBps:
    pub && stakingAddr
      ? async (user) => Number(await pub.readContract({ address: stakingAddr, abi: parseAbi(["function feeDiscountBps(address) view returns (uint256)"]), functionName: "feeDiscountBps", args: [user as Address] }))
      : undefined,
  // behind one reverse proxy set API_TRUST_PROXY=1 so the limit counts the client, not the proxy (N-111)
  orderLimit: { perMinute: Number(process.env.ORDERS_PER_MINUTE ?? 20), clientKey: process.env.API_TRUST_PROXY === "1" ? proxiedClientKey : defaultClientKey },
  tier2Gas: pub ? (user, txs) => addGasLimits(pub as never, user, txs) : undefined,
  data: new ApiData(db, SOURCES),
  kv,
  scales: new ScaleSchedule(() => []),
  geoBlocked: cfg.geoBlocked,
  orderEnv: {
    isMainnet: !cfg.HL_API_URL.includes("testnet"),
    builder: (hip3On(cfg) ? cfg.HL_BUILDER_ADDRESS || hip3Rec?.builder || undefined : undefined) as Address | undefined,
    hcAssetIndex: (c) => hcAssets.get(c),
    hcAsset: (c) => tier1.asset(c),
    elysium: { chainId: cfg.ELYSIUM_CHAIN_ID, engine: (cfg.ELYSIUM_ENGINE || undefined) as Address | undefined, usdc: (cfg.ELYSIUM_USDC || undefined) as Address | undefined },
  },
});
// a wallet's account reads its chain history in 100,000-block windows: on a slow RPC that can take
// longer than Bun's default 10 s, which would drop the request (seen as a 500 in the browser run)
export const API_IDLE_TIMEOUT_S = 60;
// error and risk alerts (docs/alerts.md): the API counts its 5xx answers and watches the worker's
// heartbeat (the worker cannot report its own death); posts go to the alert group only
const alerts = alerterFromEnv(kv, cfg.ELYSIUM_CHAIN_ID, "api");
const apiErrors = new ApiErrors();
const alertSafe = (p: Promise<unknown>) => p.catch((e) => console.error(`[alerts] ${(e as Error).message}`));
loop(async () => {
  const now = Date.now();
  const beat = await kv.get(WORKER_BEAT_KEY);
  await alertSafe(checkWorkerBeat(alerts, beat ? Number(beat) : undefined, now));
  await alertSafe(apiErrors.check(alerts, now));
}, 60_000, "api-alert-watch");
loop(async () => void (await alerts.flush()), 10_000, "api-alert-outbox");
Bun.serve({
  hostname: cfg.API_HOST,
  port: cfg.API_PORT,
  idleTimeout: API_IDLE_TIMEOUT_S,
  fetch: async (req, srv) => {
    const res = await app.fetch(req, srv);
    if (res.status >= 500) apiErrors.record(Date.now(), new URL(req.url).pathname);
    return res;
  },
});
console.log(`clubora api on ${cfg.API_HOST}:${cfg.API_PORT} (commit ${build.sha.slice(0, 12)}${build.dirty ? ", uncommitted changes" : ""})`);
