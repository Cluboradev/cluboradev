import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { createPublicClient, createWalletClient, http, type Address } from "viem";
import { accountFor } from "../keys/keystore.ts";
import { loadConfig, type Config } from "../config/index.ts";
import { connect, type Db } from "../db/client.ts";
import { RedisKV, KVHolds, type KV } from "../infra/kv.ts";
import { ResultsPipeline } from "../pipeline/pipeline.ts";
import { DbStore } from "../pipeline/db-store.ts";
import { WebhookPager } from "../pipeline/holds.ts";
import { ScaleSchedule } from "../price/price-map.ts";
import { FixtureMatcher } from "../ingest/matcher.ts";
import { buildDirectory } from "../registry/directory.ts";
import { loadFootballHistory } from "../history/football.ts";
import { loadTennisHistory } from "../history/sports.ts";
import { footballSources, FB_SOURCES, FB_ESPN_LEAGUES } from "../ingest/fb/index.ts";
import { nflSources, nbaSources, NFL_SOURCES, NBA_SOURCES } from "../ingest/us/index.ts";
import { tennisSources, TEN_SOURCES } from "../ingest/ten/index.ts";
import { cricketSources, CRI_SOURCES } from "../ingest/cri/index.ts";
import { ingestSport } from "./ingest.ts";
import { kickoffTick, calendarWindow, refreshLiveBanners } from "./match-state.ts";
import { regressionTick } from "./regression.ts";
import { restoreBook } from "./runtime.ts";
import { Publisher } from "../oracle/publisher.ts";
import { ElysiumOracleClient } from "../oracle/elysium.ts";
import { ApiData } from "../api/data.ts";
import { ElysiumIndexer } from "../indexer/elysium.ts";
import { liquidationPass } from "../keepers/liquidator.ts";
import { liquidityPoolAbi } from "../chain/abi.ts";
import { onchainClubId } from "../markets/catalog.ts";
import { parseFixtureId, clubId } from "../domain/fixture-id.ts";
import { SPORTS, TIER2, type Sport } from "../spec/params.ts";

/** oracle-pusher-ely checks for changes every 3 s (same clock as the HyperCore cadence, N-053). */
const ELY_PUSH_INTERVAL_MS = 3_000;
import type { SourceAdapter } from "../ingest/types.ts";
import { throttled } from "../ingest/throttle.ts";
import { sql as dsql } from "drizzle-orm";
import { assertNetwork } from "../config/networks.ts";

/**
 * Worker process: schedules every B§1 service.
 *   results-ingest-<sport>  every 60 s (today + yesterday, UTC)
 *   confirm-window tick      every 15 s
 *   match-state kick-off     every 60 s; live banners every 30 s
 *   regression               daily 00:00 UTC
 *   oracle-pusher-ely        every 3 s (pushes on change); HOLD sync
 *   indexer (Elysium)        every 5 s; liquidator keeper every 5 s
 * oracle-pusher-hc and halt-guard run in src/services/hc.ts (M5).
 * DRY_RUN=1 (default) signs but never sends transactions.
 */
export const SOURCES: Record<Sport, readonly string[]> = { fb: FB_SOURCES, nfl: NFL_SOURCES, nba: NBA_SOURCES, ten: TEN_SOURCES, cri: CRI_SOURCES };
export const ADAPTERS: Record<Sport, () => SourceAdapter[]> = { fb: footballSources, nfl: nflSources, nba: nbaSources, ten: tennisSources, cri: cricketSources };

/**
 * Cricket call budget (N-081): CricketData.org is asked only when a cricket fixture already has a
 * final report from another source and no applied result, at most every 5 minutes; Cricsheet's
 * archive is downloaded at most every 30 minutes.
 */
export function budgetedCricketSources(db: Db): SourceAdapter[] {
  const waiting = async () => {
    const r = await db.execute(dsql`select 1 from result_obs o left join results r on r.fixture_id = o.fixture_id
      where o.fixture_id like 'cri:%' and r.fixture_id is null and o.seen_at > now() - interval '2 days' limit 1`);
    return (r as unknown as unknown[]).length > 0;
  };
  return cricketSources().map((a) =>
    a.source === "cricketdata" ? throttled(a, { minIntervalMs: 5 * 60_000, when: waiting }) : a.source === "cricsheet" ? throttled(a, { minIntervalMs: 30 * 60_000 }) : a,
  );
}

export interface Runtime {
  cfg: Config;
  db: Db;
  kv: KV;
  pipeline: ResultsPipeline;
  matcher: FixtureMatcher;
  data: ApiData;
  book: Awaited<ReturnType<typeof restoreBook>>;
}

export async function buildRuntime(cfg = loadConfig()): Promise<Runtime & { close(): Promise<void> }> {
  const { sql, db } = connect(cfg.DATABASE_URL);
  const kv = RedisKV.connect(cfg.REDIS_URL);
  const book = await restoreBook(db);
  const fb = loadFootballHistory();
  const ten = loadTennisHistory();
  const dir = buildDirectory(fb, [...ten.latestRank.keys()].map((k) => k.slice(4)));
  let cal = await calendarWindow(db);
  const matcher = new FixtureMatcher(dir, () => cal);
  const pipeline = new ResultsPipeline({ store: new DbStore(db), book, holds: new KVHolds(kv), pager: new WebhookPager(cfg.PAGER_WEBHOOK_URL), sources: SOURCES, scales: new ScaleSchedule(() => []) });
  const data = new ApiData(db, SOURCES);
  setInterval(async () => (cal = await calendarWindow(db)), 60_000).unref();
  return { cfg, db, kv, pipeline, matcher, data, book, close: async () => { await sql.end(); await kv.r.quit(); } };
}

const today = (d = new Date()) => d.toISOString().slice(0, 10);
const yesterday = (d = new Date()) => today(new Date(d.getTime() - 86_400_000));

export async function startWorker() {
  const rt = await buildRuntime();
  const conn: ConnectionOptions = { url: rt.cfg.REDIS_URL };
  const q = new Queue("clubora", { connection: conn });
  const every = (name: string, ms: number) => q.upsertJobScheduler(name, { every: ms }, { name });
  for (const s of SPORTS) await every(`ingest:${s}`, 60_000);
  await every("confirm", 15_000);
  await every("kickoff", 60_000);
  await every("live", 30_000);
  await q.upsertJobScheduler("regression", { pattern: "0 0 * * *", tz: "UTC" }, { name: "regression" });

  const dry = rt.cfg.DRY_RUN === "1";
  const chain = { id: rt.cfg.ELYSIUM_CHAIN_ID } as const;
  const pub = rt.cfg.ELYSIUM_RPC_URL ? createPublicClient({ transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined;
  // allowed chains only, and the RPC must serve the configured chain (N-084)
  const net = await assertNetwork(rt.cfg, pub ? () => pub.getChainId() : undefined);

  // window keeper: full time opens the pool's live-result window for clubs where it holds exposure
  // keys: Foundry keystores (password at a hidden prompt at start) or raw keys in .env (N-083)
  const keeperAccount = await accountFor("WINDOW_KEEPER");
  const signerA = await accountFor("ORACLE_SIGNER_A");
  const signerB = await accountFor("ORACLE_SIGNER_B");
  const pusherAccount = await accountFor("ELY_PUSHER");
  const liquidatorAccount = await accountFor("LIQUIDATOR");
  const keeperWallet = keeperAccount && rt.cfg.ELYSIUM_RPC_URL ? createWalletClient({ account: keeperAccount, transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined;
  const onFullTime = async (fixtureId: string, at: Date) => {
    if (!rt.cfg.ELYSIUM_POOL || dry || !keeperWallet) return;
    const fx = parseFixtureId(fixtureId);
    for (const c of [clubId(fx.sport, fx.home), clubId(fx.sport, fx.away)]) {
      const endsAt = BigInt(Math.floor(at.getTime() / 1000) + TIER2.withdrawWindowMaxSeconds);
      await keeperWallet.writeContract({ address: rt.cfg.ELYSIUM_POOL as Address, abi: liquidityPoolAbi, functionName: "openWindow", args: [onchainClubId(c), endsAt], chain: null, account: keeperWallet.account! }).catch((e) => console.error("[window-keeper]", (e as Error).message));
    }
  };

  const cricket = budgetedCricketSources(rt.db); // built once so the throttles keep their state
  const sourcesFor = (s: Sport) => (s === "cri" ? cricket : ADAPTERS[s]());
  const w = new Worker(
    "clubora",
    async (job) => {
      const [kind, sport] = job.name.split(":") as [string, Sport];
      if (kind === "ingest") return ingestSport(sport, sourcesFor(sport), [yesterday(), today()], { matcher: rt.matcher, pipeline: rt.pipeline, kv: rt.kv, onFullTime });
      if (kind === "confirm") return rt.pipeline.tick(new Date());
      if (kind === "kickoff") return kickoffTick(rt.db);
      if (kind === "live") return refreshLiveBanners(rt.kv, [...Object.values(FB_ESPN_LEAGUES).slice(0, 6), "football/nfl", "basketball/nba"]);
      if (kind === "regression") {
        const out: Record<string, number> = {};
        for (const s of SPORTS) {
          const ch = await regressionTick(s, rt.book, rt.kv, today(), process.env[`${s.toUpperCase()}_SEASON_START`]);
          if (ch.length) await new DbStore(rt.db).addRatings(rt.pipeline.toRows(s, ch));
          out[s] = ch.length;
        }
        return out;
      }
    },
    { connection: conn, concurrency: 1 },
  );

  // oracle-pusher-ely: every 3 s, on change
  if (rt.cfg.ELYSIUM_ORACLE && signerA && signerB) {
    const client = new ElysiumOracleClient({
      chainId: chain.id,
      oracle: rt.cfg.ELYSIUM_ORACLE as Address,
      signerA,
      signerB,
      wallet: pusherAccount && rt.cfg.ELYSIUM_RPC_URL ? createWalletClient({ account: pusherAccount, transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined,
      publicClient: pub as never,
      dryRun: dry,
    });
    const publisher = new Publisher({ venue: "ely", store: { lastPublished: (v) => rt.data.lastPublished(v), record: (r) => rt.data.recordPushes(r) }, client, truth: () => rt.data.truePrices(), clubs: () => rt.data.tierClubs() });
    const heldOnChain = new Set<string>();
    setInterval(async () => {
      try {
        await publisher.step();
        const holds = new Set((await new KVHolds(rt.kv).list()).map((h) => h.clubId));
        for (const c of holds) if (!heldOnChain.has(c)) (await client.setHold(c, true), heldOnChain.add(c));
        for (const c of [...heldOnChain]) if (!holds.has(c)) (await client.setHold(c, false), heldOnChain.delete(c));
      } catch (e) {
        console.error("[oracle-pusher-ely]", (e as Error).message);
      }
    }, ELY_PUSH_INTERVAL_MS).unref();
  }

  // indexer + liquidator keepers
  if (pub && rt.cfg.ELYSIUM_ENGINE) {
    const idx = new ElysiumIndexer(rt.kv, pub as never, rt.cfg.ELYSIUM_ENGINE as Address, BigInt(process.env.ELYSIUM_FROM_BLOCK ?? "0"));
    const wallet = liquidatorAccount ? createWalletClient({ account: liquidatorAccount, transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined;
    setInterval(async () => {
      try {
        await idx.sync();
        await liquidationPass({ indexer: idx, publicClient: pub as never, wallet, engine: rt.cfg.ELYSIUM_ENGINE as Address, dryRun: dry || !wallet });
      } catch (e) {
        console.error("[indexer/liquidator]", (e as Error).message);
      }
    }, 5_000).unref();
  }
  console.log(`clubora worker running (chain ${net.chainId}${net.testOnly ? ", test-only" : ""}, dry-run: ${dry})`);
  return { rt, w, q };
}

if (import.meta.main) await startWorker();
