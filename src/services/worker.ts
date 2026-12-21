import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { createPublicClient, createWalletClient, http, type Address, type LocalAccount } from "viem";
import { parseAbiItem, toEventSelector, type AbiEvent, type Hex } from "viem";
import { checkOracleSenders, checkTimelockSchedules } from "../alerts/checks.ts";
import { accountFor } from "../keys/keystore.ts";
import { hip3On, loadConfig, type Config } from "../config/index.ts";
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
import { CATCHUP, catchUpSport } from "./catchup.ts";
import { kickoffTick, calendarWindow, refreshLiveBanners, missingResults } from "./match-state.ts";
import { regressionTick } from "./regression.ts";
import { restoreBook } from "./runtime.ts";
import { Publisher } from "../oracle/publisher.ts";
import { ElysiumOracleClient } from "../oracle/elysium.ts";
import { ApiData } from "../api/data.ts";
import { ElysiumIndexer } from "../indexer/elysium.ts";
import { liquidationPass, settlePass } from "../keepers/liquidator.ts";
import { queueWindows, windowPass } from "../keepers/window-keeper.ts";
import { withdrawPass } from "../keepers/withdrawals.ts";
import { hip3PusherPart } from "./hip3-part.ts";
import { feeRoutingPass } from "../keepers/fee-router.ts";
import { haltedClubs } from "./hc.ts";
import { HL_PUSH_INTERVAL_MS } from "../oracle/hypercore.ts";
import { onchainClubId } from "../markets/catalog.ts";
import { alerterFromEnv } from "../alerts/alerter.ts";
import { checkMissingResults, checkFeeRouting, checkApi, checkGas, checkHolds, checkJob, checkKeeper, checkLocks, checkLoops, checkPool, checkPosts, checkSignerB, RpcWatch } from "../alerts/checks.ts";
import { formatUnits } from "viem";
import { senderFor } from "../chain/sender.ts";
import { clubOracleAbi, liquidityPoolAbi } from "../chain/abi.ts";
import { revertName } from "../chain/revert.ts";
import { RemoteOracleSigner, type OracleSigner } from "../signer/signer.ts";
import { runLockPass, loadLockFixtures } from "./match-locks.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseFixtureId, clubId } from "../domain/fixture-id.ts";
import { SPORTS, TIER2, type Sport } from "../spec/params.ts";

/** oracle-pusher-ely checks for changes every 3 s (same clock as the HyperCore cadence, N-053). */
const ELY_PUSH_INTERVAL_MS = 3_000;
import type { SourceAdapter } from "../ingest/types.ts";
import { throttled } from "../ingest/throttle.ts";
import { sql as dsql } from "drizzle-orm";
import { assertNetwork } from "../config/networks.ts";
import { deployFromBlock, deskAddresses, logIndexFor } from "../api/addresses.ts";
import { loadCalendar, calendarDates, CALENDAR_SOURCES } from "./calendar.ts";
import { keyedParts, formatKeyedParts, loop, loopBeats, type KeyedPart, type Role } from "./keyed-parts.ts";

/** the worker's heartbeat in Redis, read by the API's alert watch (worker-down) */
export const WORKER_BEAT_KEY = "clubora:hb:worker";

/** jobs processed side by side: five ingests, calendar, started (tennis), confirm, kickoff, live, regression */
export const WORKER_CONCURRENCY = 11;
/**
 * Sports whose listed start is an estimate (tennis: order of play). Their schedule is read every
 * minute, as their results are, so a match seen under way before its listed time starts (and its
 * players are locked) at once (N-112).
 */
export const STARTED_EVERY_MINUTE: Sport[] = ["ten"];

/**
 * Worker process: schedules every B§1 service.
 *   results-ingest-<sport>  every 60 s (today + yesterday, UTC)
 *   confirm-window tick      every 15 s
 *   match-state kick-off     every 60 s; live banners every 30 s
 *   regression               daily 00:00 UTC
 *   oracle-pusher-ely        every 3 s (pushes on change); HOLD sync
 *   indexer (Elysium)        every 5 s; liquidator keeper every 5 s
 *   window keeper            every 10 s: live-result windows, then queued pool withdrawals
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
  dir: ReturnType<typeof buildDirectory>;
  refreshCalendar(): Promise<void>;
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
  const refreshCalendar = async () => void (cal = await calendarWindow(db));
  // stopped by close(): a refresh after the connection ends would fail (seen in the test suite)
  const calTimer = setInterval(() => refreshCalendar().catch((e) => console.error("[calendar]", (e as Error).message)), 60_000);
  calTimer.unref();
  return { cfg, db, kv, pipeline, matcher, dir, refreshCalendar, data, book, close: async () => { clearInterval(calTimer); await sql.end(); await kv.r.quit(); } };
}

const today = (d = new Date()) => d.toISOString().slice(0, 10);
const yesterday = (d = new Date()) => today(new Date(d.getTime() - 86_400_000));

export async function startWorker() {
  const rt = await buildRuntime();
  const conn: ConnectionOptions = { url: rt.cfg.REDIS_URL };
  const q = new Queue("clubora", { connection: conn });
  const every = (name: string, ms: number) => q.upsertJobScheduler(name, { every: ms }, { name });
  for (const s of SPORTS) await every(`ingest:${s}`, 60_000);
  // fixtures calendar (N-088): at start, then every 15 minutes
  await every("calendar", 15 * 60_000);
  await q.add("calendar", {}, { jobId: `calendar-start-${Date.now()}` });
  for (const s of STARTED_EVERY_MINUTE) await every(`started:${s}`, 60_000);
  await every("confirm", 15_000);
  await every("kickoff", 60_000);
  await every("live", 30_000);
  await q.upsertJobScheduler("regression", { pattern: "0 0 * * *", tz: "UTC" }, { name: "regression" });

  const dry = rt.cfg.DRY_RUN === "1";
  const chain = { id: rt.cfg.ELYSIUM_CHAIN_ID } as const;
  const pub = rt.cfg.ELYSIUM_RPC_URL ? createPublicClient({ transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined;
  // allowed chains only, and the RPC must serve the configured chain (N-084)
  const net = await assertNetwork(rt.cfg, pub ? () => pub.getChainId() : undefined);
  // error and risk alerts to the alert group only (docs/alerts.md); log only when not set up
  const alerts = alerterFromEnv(rt.kv, net.chainId, "worker");
  const alertSafe = (what: string, p: Promise<unknown>) => p.catch((e) => console.error(`[alerts] ${what}: ${(e as Error).message}`));

  // window keeper: full time opens the pool's live-result window for clubs where it holds exposure
  // keys: Foundry keystores (password at a hidden prompt at start) or raw keys in .env (N-083)
  // a keystore that fails to open turns its part off (reported below) instead of stopping the worker
  const missing: Partial<Record<Role, string>> = {};
  const load = async (role: Role) => {
    try {
      return await accountFor(role);
    } catch (e) {
      missing[role] = `${role}: ${(e as Error).message.split("\n")[0]}`;
      return undefined;
    }
  };
  const keeperAccount = await load("WINDOW_KEEPER");
  const signerA = await load("ORACLE_SIGNER_A");
  // signer B: its own service on another machine, reached through an SSH tunnel (N-093); a local
  // keystore only when ORACLE_SIGNER_B_URL is not set (development and tests)
  const signerBUrl = process.env.ORACLE_SIGNER_B_URL;
  let signerB: OracleSigner | LocalAccount | undefined;
  let signerBCheck: (() => Promise<unknown>) | undefined;
  if (signerBUrl) {
    try {
      const secretFile = process.env.ORACLE_SIGNER_B_SECRET_FILE;
      if (!secretFile) throw new Error("ORACLE_SIGNER_B_SECRET_FILE not set");
      const secret = readFileSync(secretFile.replace(/^~/, homedir()), "utf8").trim();
      signerBCheck = () => RemoteOracleSigner.info(signerBUrl, secret);
      const info = await RemoteOracleSigner.info(signerBUrl, secret);
      if (info.chainId !== rt.cfg.ELYSIUM_CHAIN_ID || info.oracle.toLowerCase() !== String(rt.cfg.ELYSIUM_ORACLE).toLowerCase()) throw new Error(`the service signs for chain ${info.chainId} / ${info.oracle}, not this worker's`);
      if (pub && rt.cfg.ELYSIUM_ORACLE) {
        const onchainB = (await pub.readContract({ address: rt.cfg.ELYSIUM_ORACLE as Address, abi: clubOracleAbi, functionName: "signerB" })) as Address;
        if (onchainB.toLowerCase() !== info.address.toLowerCase()) throw new Error(`the service's key ${info.address} is not ClubOracle's signer B ${onchainB}`);
      }
      signerB = new RemoteOracleSigner(info.address, signerBUrl, secret, rt.cfg.ELYSIUM_CHAIN_ID, rt.cfg.ELYSIUM_ORACLE as Address);
    } catch (e) {
      missing.ORACLE_SIGNER_B = `signer B service at ${signerBUrl}: ${(e as Error).message.split("\n")[0]}`;
    }
  } else signerB = await load("ORACLE_SIGNER_B");
  const pusherAccount = await load("ELY_PUSHER");
  const liquidatorAccount = await load("LIQUIDATOR");
  const parts = keyedParts({
    dry,
    rpc: !!rt.cfg.ELYSIUM_RPC_URL,
    oracle: rt.cfg.ELYSIUM_ORACLE,
    pool: rt.cfg.ELYSIUM_POOL,
    engine: rt.cfg.ELYSIUM_ENGINE,
    accounts: { WINDOW_KEEPER: keeperAccount?.address, ORACLE_SIGNER_A: signerA?.address, ORACLE_SIGNER_B: signerB?.address, ELY_PUSHER: pusherAccount?.address, LIQUIDATOR: liquidatorAccount?.address },
    missing,
    signerBRemote: signerBUrl,
  });
  const on = (n: KeyedPart["name"]) => parts.find((p) => p.name === n)!.started;
  // one sender per wallet (N-106): every transaction of a wallet goes out in order, nonce kept here
  const senderOf = (a: LocalAccount | undefined) => (a && pub && rt.cfg.ELYSIUM_RPC_URL ? senderFor(pub, a, chain.id, { rpcUrl: rt.cfg.ELYSIUM_RPC_URL, log: (m) => console.error(m) }) : undefined);
  const keeperSender = senderOf(keeperAccount);
  // full time queues the window for both clubs in Redis; the keeper pass below sends each until it lands
  const onFullTime = async (fixtureId: string, at: Date) => {
    if (!on("window keeper")) return;
    const fx = parseFixtureId(fixtureId);
    // market clubs only (N-112): a club with no market has no pool exposure, so its window holds nothing
    const markets = new Set(await rt.data.tierClubs());
    const sides = [clubId(fx.sport, fx.home), clubId(fx.sport, fx.away)].filter((c) => markets.has(c));
    if (sides.length) await queueWindows(rt.kv, fixtureId, sides, Math.floor(at.getTime() / 1000) + TIER2.withdrawWindowMaxSeconds);
  };
  // the FeeRouter of this deployment (record contracts/deployments/<chain>.json, or ELYSIUM_FEE_ROUTER)
  const feeRouter = (process.env.ELYSIUM_FEE_ROUTER || feeRouterFromRecord(rt.cfg.ELYSIUM_CHAIN_ID)) as Address | undefined;
  if (on("window keeper")) {
    loop(async () => {
      const r = await windowPass({
        kv: rt.kv,
        sender: dry ? undefined : keeperSender,
        estimate: async (t) => {
          try {
            return ((await pub!.estimateGas({ account: keeperAccount!.address, to: t.to, data: t.data })) * 3n) / 2n;
          } catch (e) {
            throw new Error(`reverts ${revertName(e, liquidityPoolAbi) ?? (e as Error).message.split("\n")[0]}`);
          }
        },
        publicClient: pub as never,
        pool: rt.cfg.ELYSIUM_POOL as Address,
        nowS: Math.floor(Date.now() / 1000),
        dryRun: dry,
      });
      if (r.opened.length) console.log(`[window-keeper] ${dry ? "dry run: would open" : "opened"} the live-result window for ${r.opened.join(", ")}`);
      // queued pool withdrawals (L-13): each one pays out once the windows it waited for have closed
      const wd = await withdrawPass({ kv: rt.kv, publicClient: pub as never, sender: dry ? undefined : keeperSender, pool: rt.cfg.ELYSIUM_POOL as Address, dryRun: dry });
      if (wd.paid.length) console.log(`[withdrawals] ${dry ? "dry run: would pay" : "paid"} queued withdrawal(s) ${wd.paid.join(", ")}`);
      if (!dry) await alertSafe("withdrawals", checkKeeper(alerts, "withdrawal", wd.failed, wd.paid));
      // the daily fee split (Overview "Token: Fee routing", N-077): FeeRouter.distribute() from this wallet
      if (feeRouter && rt.cfg.ELYSIUM_USDC) {
        try {
          const fr = await feeRoutingPass({ kv: rt.kv, publicClient: pub as never, sender: dry ? undefined : keeperSender, router: feeRouter, usdc: rt.cfg.ELYSIUM_USDC as Address, dryRun: dry });
          if (fr.status === "sent" && fr.routed) {
            const u = (x: bigint) => formatUnits(x, 6);
            console.log(`[fee-routing] split ${u(fr.routed.total)} USDC: operations and insurance ${u(fr.routed.operations)}, treasury ${u(fr.routed.treasury)}, staker rebates ${u(fr.routed.rebates)}, buyback ${u(fr.routed.buyback)} (${fr.routed.hash})`);
          } else if (fr.status === "dry-run") console.log(`[fee-routing] dry run: would split ${formatUnits(fr.balance ?? 0n, 6)} USDC`);
          if (!dry && fr.status !== "done-today" && fr.status !== "too-early") await alertSafe("fee-routing", checkFeeRouting(alerts, true));
        } catch (e) {
          const msg = (e as Error).message.split("\n")[0]!;
          console.error(`[fee-routing] ${msg}; tried again next pass`);
          if (!dry) await alertSafe("fee-routing", checkFeeRouting(alerts, false, msg));
        }
      }
    }, 10_000, "window-keeper");
  }

  const cricket = budgetedCricketSources(rt.db); // built once so the throttles keep their state
  const sourcesFor = (s: Sport) => (s === "cri" ? cricket : ADAPTERS[s]());
  const lastCatchUp = new Map<Sport, number>();
  const w = new Worker(
    "clubora",
    async (job) => {
      const [kind, sport] = job.name.split(":") as [string, Sport];
      if (kind === "ingest") {
        const st = await ingestSport(sport, sourcesFor(sport), [yesterday(), today()], { matcher: rt.matcher, pipeline: rt.pipeline, kv: rt.kv, onFullTime });
        // games missed in an outage of more than a day: read again, at most every 30 minutes per sport
        if (Date.now() - (lastCatchUp.get(sport) ?? 0) >= CATCHUP.everyMs) {
          lastCatchUp.set(sport, Date.now());
          const c = await catchUpSport(rt, sport, sourcesFor(sport)).catch((e) => void console.error(`[catch-up ${sport}]`, (e as Error).message));
          if (c?.observed) console.log(`[catch-up ${sport}] read ${c.dates.join(", ")} again: ${c.observed} new report(s)`);
        }
        return st;
      }
      if (kind === "calendar") {
        const st = await loadCalendar(rt.db, rt.dir, calendarDates(new Date()));
        await rt.refreshCalendar();
        return { ...st, errors: st.errors.slice(0, 10) };
      }
      if (kind === "started") {
        const now = new Date();
        const st = await loadCalendar(rt.db, rt.dir, [today(now), today(new Date(now.getTime() + 86_400_000))], { [sport]: CALENDAR_SOURCES[sport] });
        if (st.startedEarly) {
          console.log(`[calendar] ${st.startedEarly} ${sport} match(es) seen live before their listed time: started now`);
          await rt.refreshCalendar();
        }
        return { startedEarly: st.startedEarly, errors: st.errors.slice(0, 5) };
      }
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
    // the five sports, the calendar and the ticks run side by side; the results pipeline serialises
    // its own evaluations (N-088), so a fixture is never applied twice
    { connection: conn, concurrency: WORKER_CONCURRENCY },
  );
  w.on("failed", (job, err) => void alertSafe("jobs", checkJob(alerts, job?.name ?? "job", true, err.message.split("\n")[0])));
  w.on("completed", (job) => void alertSafe("jobs", checkJob(alerts, job.name, false)));

  // oracle-pusher-ely: every 3 s after the last pass ended, every club whose Form Price differs from
  // what this venue last published (so results applied while it was off are posted too)
  if (on("oracle pusher")) {
    // this deployment's post interval (N-105): 10 minutes on mainnet, 30 s by default on test chains
    const minPostIntervalS = Number(await pub!.readContract({ address: rt.cfg.ELYSIUM_ORACLE as Address, abi: clubOracleAbi, functionName: "MIN_POST_INTERVAL" }));
    // and its gap between two locks of a club (N-109): 1 hour on mainnet, 60 s by default on test chains
    const lockGapS = Number(await pub!.readContract({ address: rt.cfg.ELYSIUM_ORACLE as Address, abi: clubOracleAbi, functionName: "MIN_UNLOCKED_GAP" }));
    console.log(`[oracle-pusher-ely] ClubOracle post interval ${minPostIntervalS} s, lock gap ${lockGapS} s`);
    const client = new ElysiumOracleClient({
      minPostIntervalS,
      chainId: chain.id,
      oracle: rt.cfg.ELYSIUM_ORACLE as Address,
      signerA: signerA!,
      signerB: signerB!,
      wallet: pusherAccount && rt.cfg.ELYSIUM_RPC_URL ? createWalletClient({ account: pusherAccount, transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined,
      publicClient: pub as never,
      rpcUrl: rt.cfg.ELYSIUM_RPC_URL,
      dryRun: dry,
    });
    const publisher = new Publisher({ venue: "ely", store: { lastPublished: async (v) => (dry ? rt.data.lastPublished(v, true) : client.publishedPrices(await rt.data.tierClubs())), record: (r) => rt.data.recordPushes(r) }, client, truth: () => rt.data.truePrices(), clubs: () => rt.data.tierClubs() });
    const heldOnChain = new Set<string>();
    // match locks (N-091): planned from the calendar every minute; set, moved, extended and released
    // with both signatures, sent from the pusher's wallet (dry run: printed only)
    const lockPass = async () => {
      const clubs = await rt.data.tierClubs();
      const [fixtures, truth] = await Promise.all([loadLockFixtures(rt.db, clubs), rt.data.truePrices()]);
      await runLockPass({ client, clubs, fixtures, nowS: Math.floor(Date.now() / 1000), converged: (c) => publisher.converged(c, truth.get(c)), gapS: lockGapS, dryRun: dry });
    };
    // the first lock pass runs before the first price pass: a club whose match is under way, or
    // finished with its result not applied yet, is locked before anything is posted (N-107)
    await lockPass().catch((e) => console.error("[match-locks]", (e as Error).message));
    setTimeout(() => loop(lockPass, 60_000, "match-locks"), 60_000).unref?.();
    loop(async () => {
      const t = Date.now();
      const rows = await publisher.step();
      if (!dry) await alertSafe("posts", checkPosts(alerts, rows.filter((r) => r.status === "failed").map((r) => r.clubId), rows.filter((r) => r.status === "sent").map((r) => r.clubId), client.lastError, client.capped));
      const pushed = rows.filter((r) => r.status !== "halted");
      if (pushed.length) {
        const bad = pushed.filter((r) => r.status === "failed").length;
        console.log(`[oracle-pusher-ely] ${dry ? "dry run: recorded" : "posted"} ${pushed.length - bad} price(s)${bad ? `, ${bad} failed (retried next pass)` : ""} in ${((Date.now() - t) / 1000).toFixed(1)} s`);
      }
      const holds = new Set((await new KVHolds(rt.kv).list()).map((h) => h.clubId));
      for (const c of holds) if (!heldOnChain.has(c)) (await client.setHold(c, true), heldOnChain.add(c));
      for (const c of [...heldOnChain]) if (!holds.has(c)) (await client.setHold(c, false), heldOnChain.delete(c));
    }, ELY_PUSH_INTERVAL_MS, "oracle-pusher-ely");
  }

  // indexer + liquidator keepers: every 5 s after the last pass ended
  if (on("liquidator")) {
    const idx = new ElysiumIndexer(rt.kv, pub as never, rt.cfg.ELYSIUM_ENGINE as Address, BigInt(process.env.ELYSIUM_FROM_BLOCK ?? "0"));
    const wallet = liquidatorAccount && !dry ? createWalletClient({ account: liquidatorAccount, transport: http(rt.cfg.ELYSIUM_RPC_URL) }) : undefined;
    const liquidatorSender = dry ? undefined : senderOf(liquidatorAccount);
    loop(async () => {
      await idx.sync();
      if (idx.lastRebuild) {
        console.log(`[indexer] built from another deployment (${idx.lastRebuild.was ?? "no stamp"}); cleared and rebuilt from ${idx.lastRebuild.now}`);
        await alertSafe("indexer-rebuilt", alerts.event(`indexer-rebuilt:${idx.lastRebuild.now}`, { name: "indexer-rebuilt", level: "warn", what: `The indexer's records were built from another deployment (${idx.lastRebuild.was ?? "no stamp"}). They were cleared and rebuilt from chain for ${idx.lastRebuild.now}. HyperCore volume older than the trades Hyperliquid still serves is not rebuilt.`, who: "Dev checks the deployment record and the env." }));
      }
      const r = await liquidationPass({ indexer: idx, publicClient: pub as never, wallet, sender: liquidatorSender, engine: rt.cfg.ELYSIUM_ENGINE as Address, dryRun: dry || !wallet });
      if (r.liquidated.length || r.failed.length) console.log(`[liquidator] ${dry || !wallet ? "would liquidate" : "liquidated"} ${r.liquidated.join(", ") || "-"}${r.failed.length ? `; failed ${r.failed.join(", ")}` : ""}`);
      // queued closes (N-091): settle every one whose club is no longer locked
      const st = await settlePass({ indexer: idx, publicClient: pub as never, wallet, sender: liquidatorSender, engine: rt.cfg.ELYSIUM_ENGINE as Address, oracle: rt.cfg.ELYSIUM_ORACLE as Address, dryRun: dry || !wallet });
      if (!dry && wallet) {
        await alertSafe("liquidations", checkKeeper(alerts, "liquidation", r.failed, r.liquidated));
        await alertSafe("settles", checkKeeper(alerts, "close", st.failed, st.settled));
      }
      if (st.settled.length || st.failed.length) console.log(`[settle] ${dry || !wallet ? "would settle" : "settled"} ${st.settled.join(", ") || "-"}${st.failed.length ? `; failed ${st.failed.join(", ")}` : ""}`);
    }, 5_000, "indexer/liquidator");
  }
  // log index (src/indexer/logs.ts): every log of the deployment's contracts, for the API's wallet
  // history (no full log scan per account load); every 5 s, needs no key
  const deskAddr = deskAddresses(rt.cfg);
  if (pub && deskAddr) {
    const logIndex = logIndexFor(rt.kv, pub as never, rt.cfg.ELYSIUM_CHAIN_ID, deskAddr, deployFromBlock(rt.cfg));
    loop(async () => {
      const n = await logIndex.sync();
      if (n) console.log(`[log index] ${n} new log(s)`);
    }, 5_000, "log index");
  }
  // Tier 1 (B§1, B§6; docs/HIP3.md): the HIP-3 oracle push every 3 s from the same applied
  // results; sends only once the flagships are deployed (record) with the oracle updater key
  // V1 (N-129): HIP3_ROUTE unset = Tier 1 off, whatever HL_DEX says; the flagship board is V2
  const hlDex = hip3On(rt.cfg) ? rt.cfg.HL_DEX.trim() : "";
  if (!hip3On(rt.cfg)) console.log("[hc pusher] off: HIP3_ROUTE unset (V1 runs Elysium only; the flagship board comes in V2, N-129)");
  const hip3 = hlDex
    ? hip3PusherPart({
        apiUrl: rt.cfg.HL_API_URL,
        network: rt.cfg.HL_API_URL.includes("testnet") ? "testnet" : "mainnet",
        dex: hlDex,
        updater: process.env.HL_ORACLE_UPDATER_KEYSTORE || process.env.HL_ORACLE_UPDATER_KEY ? ((await accountFor("HL_ORACLE_UPDATER").catch((e) => void console.error(`[hc pusher] key: ${(e as Error).message.split("\n")[0]}`))) as LocalAccount | undefined) : undefined,
        dry,
        truth: () => rt.data.truePrices(),
        halted: () => haltedClubs(rt.kv),
        record: (r) => rt.data.recordPushes(r),
        alerts,
        kv: rt.kv,
        formPrice: await rt.data.truePrices(),
      })
    : undefined;
  if (hip3) {
    console.log(`[hc pusher] ${hip3.assets.length} flagship(s) on ${hlDex} (route ${rt.cfg.HIP3_ROUTE}): ${hip3.sending ? "pushing" : `dry run (${hip3.why})`}`);
    loop(async () => {
      const res = await hip3.step();
      const bad = res.filter((r) => !r.ok);
      const moved = res.reduce((n, r) => n + r.changed.length, 0);
      if (moved || bad.length) console.log(`[hc pusher] ${hip3.sending ? "pushed" : "dry run:"} ${res.length - bad.length} dex(es), ${moved} price change(s)${bad.length ? `; failed ${bad.map((r) => `${r.dex} (${r.error})`).join(", ")}` : ""}`);
    }, HL_PUSH_INTERVAL_MS, "hc pusher");
    if (hip3.sending) loop(() => hip3.builderWatch(), 600_000, "hc builder watch");
    loop(async () => void (await hip3.index()), 10_000, "hc indexer");
  }

  // the alert watch (docs/alerts.md): every minute the loops, signer B, the RPC and the API; every
  // 10 minutes the chain (keeper gas, pool value, match locks near the cap, holds); every 10 s the outbox
  const rpc = new RpcWatch();
  let watchPass = 0;
  const minGas = Number(process.env.ALERT_MIN_GAS ?? 0.001);
  const minPool = Number(process.env.ALERT_MIN_POOL_USDC ?? 5_000);
  loop(async () => {
    const now = Date.now();
    await rt.kv.set(WORKER_BEAT_KEY, String(now));
    await alertSafe("loops", checkLoops(alerts, loopBeats, now));
    if (signerBCheck) await alertSafe("signer-b", signerBCheck().then(() => checkSignerB(alerts, true), (e) => checkSignerB(alerts, false, (e as Error).message)));
    if (pub) await alertSafe("rpc", pub.getBlockNumber().then(() => rpc.check(alerts, true, now), (e) => rpc.check(alerts, false, now, (e as Error).message.split("\n")[0])));
    await alertSafe("api", fetch(`http://127.0.0.1:${rt.cfg.API_PORT}/health`, { signal: AbortSignal.timeout(10_000) }).then((r) => checkApi(alerts, r.ok), () => checkApi(alerts, false)));
    if (pub && watchPass++ % 10 === 0) await alertSafe("chain", chainWatch());
  }, 60_000, "alert-watch");
  // results that never arrived (docs/alerts.md results-missing): every 10 minutes, from the database
  loop(async () => void (await alertSafe("results-missing", missingResults(rt.db).then((m) => checkMissingResults(alerts, m)))), 600_000, "results-watch");
  // every oracle write since the last pass: who sent it (N-132), once a minute
  const foreign: { tx: string; from: string; what: string; seenAt: number }[] = [];
  const ORACLE_SENDERS_KEY = `alerts:oracle-senders:from:${rt.cfg.ELYSIUM_ORACLE.toLowerCase()}`;
  let oracleFrom: bigint | undefined;
  async function oracleSenders(now: number) {
    const head = await pub!.getBlockNumber();
    // the last block checked is kept in Redis, so writes while the worker was down are still checked (review I-15)
    const saved = oracleFrom === undefined ? await rt.kv.get(ORACLE_SENDERS_KEY) : null;
    const from = oracleFrom ?? (saved && /^\d+$/.test(saved) && BigInt(saved) <= head ? BigInt(saved) : head);
    const to = from + 4999n < head ? from + 4999n : head;
    const logs = await pub!.getLogs({ address: rt.cfg.ELYSIUM_ORACLE as Address, fromBlock: from, toBlock: to });
    const kinds: Record<string, string> = Object.fromEntries(["Posted", "Hold", "LockSet", "LockReleased"].map((n) => [toEventSelector(clubOracleAbi.find((x) => x.type === "event" && x.name === n) as AbiEvent), n === "Posted" ? "price post" : n === "Hold" ? "hold" : "lock"]));
    for (const tx of new Set(logs.map((l) => l.transactionHash).filter(Boolean) as Hex[])) {
      const t = await pub!.getTransaction({ hash: tx });
      if (t.from.toLowerCase() === pusherAccount!.address.toLowerCase() || foreign.some((f) => f.tx === tx)) continue;
      const l = logs.find((x) => x.transactionHash === tx)!;
      foreign.push({ tx, from: t.from, what: kinds[l.topics[0] ?? ""] ?? "write", seenAt: now });
    }
    oracleFrom = to + 1n;
    await rt.kv.set(ORACLE_SENDERS_KEY, oracleFrom.toString());
    await checkOracleSenders(alerts, foreign, now);
  }
  if (pub && rt.cfg.ELYSIUM_ORACLE && pusherAccount) loop(async () => void (await alertSafe("oracle senders", oracleSenders(Date.now()))), 60_000, "oracle-senders");
  // changes scheduled on the timelock (review L-27), once a minute; the alert is the public notice
  const scheduled: { id: string; target: string; selector: string; readyAt: number; tx: string }[] = [];
  let timelockFrom: bigint | undefined;
  const callScheduled = parseAbiItem("event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)");
  async function timelockWatch() {
    // from the deployment's first block after a restart, so a change scheduled while the worker was down
    // is still shown; up to 20 chunks of 5,000 blocks a pass
    const head = await pub!.getBlockNumber();
    for (let i = 0; i < 20; i++) {
      const from = timelockFrom ?? BigInt(process.env.ELYSIUM_FROM_BLOCK || head.toString());
      if (from > head) break;
      const to = from + 4999n < head ? from + 4999n : head;
      const logs = await pub!.getLogs({ address: rt.cfg.TIMELOCK as Address, event: callScheduled, fromBlock: from, toBlock: to });
      for (const l of logs) {
        if (scheduled.some((s) => s.id === l.args.id && s.target === l.args.target)) continue;
        const ts = Number((await pub!.getBlock({ blockNumber: l.blockNumber! })).timestamp);
        scheduled.push({ id: l.args.id!, target: l.args.target!, selector: (l.args.data ?? "0x").slice(0, 10), readyAt: ts + Number(l.args.delay ?? 0n), tx: l.transactionHash! });
      }
      timelockFrom = to + 1n;
    }
    await checkTimelockSchedules(alerts, scheduled, Math.floor(Date.now() / 1000));
  }
  if (pub && rt.cfg.TIMELOCK) loop(async () => void (await alertSafe("timelock", timelockWatch())), 60_000, "timelock-watch");
  loop(async () => void (await alerts.flush()), 10_000, "alert-outbox");
  async function chainWatch() {
    const wallets = [["pusher", pusherAccount], ["window-keeper", keeperAccount], ["liquidator", liquidatorAccount]] as const;
    const bal = await Promise.all(wallets.filter(([, a]) => a).map(async ([role, a]) => ({ role, address: a!.address, balance: Number(formatUnits(await pub!.getBalance({ address: a!.address }), 18)) })));
    await checkGas(alerts, bal, minGas, net.gasSymbol);
    if (rt.cfg.ELYSIUM_POOL) await checkPool(alerts, Number(formatUnits((await pub!.readContract({ address: rt.cfg.ELYSIUM_POOL as Address, abi: liquidityPoolAbi, functionName: "nav" })) as bigint, 6)), minPool);
    if (rt.cfg.ELYSIUM_ORACLE) {
      const clubs = await rt.data.tierClubs();
      const oracle = rt.cfg.ELYSIUM_ORACLE as Address;
      const locks: { clubId: string; start: number; end: number }[] = [];
      const held: string[] = [];
      for (let i = 0; i < clubs.length; i += 20)
        await Promise.all(
          clubs.slice(i, i + 20).map(async (c) => {
            const id = onchainClubId(c);
            const [start, end] = (await pub!.readContract({ address: oracle, abi: clubOracleAbi, functionName: "lockOf", args: [id] })) as readonly bigint[];
            const [, , isHeld] = (await pub!.readContract({ address: oracle, abi: clubOracleAbi, functionName: "priceOf", args: [id] })) as readonly [bigint, bigint, boolean];
            locks.push({ clubId: c, start: Number(start), end: Number(end) });
            if (isHeld) held.push(c);
          }),
        );
      await checkLocks(alerts, locks, Math.floor(Date.now() / 1000));
      await checkHolds(alerts, held);
    }
  }
  console.log(`[alerts] ${alerts.enabled ? "posting to the alert group" : "log only (alert bot not set up)"}`);
  console.log(formatKeyedParts(parts));
  console.log(`clubora worker running (chain ${net.chainId}${net.testOnly ? ", test-only" : ""}, dry-run: ${dry})`);
  return { rt, w, q };
}

if (import.meta.main) {
  // one worker per chain, on its server only: refuses anywhere else before anything opens
  (await import("./worker-host.ts")).assertWorkerHost();
  await startWorker();
}

/** the FeeRouter address from the deployment record, if there is one */
export function feeRouterFromRecord(chainId: number): string | undefined {
  const f = new URL(`../../contracts/deployments/${chainId}.json`, import.meta.url);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { contracts?: { feeRouter?: string } }).contracts?.feeRouter : undefined;
}

