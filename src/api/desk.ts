import { sql } from "drizzle-orm";
import { formatUnits, parseAbi, parseAbiItem, parseEventLogs, type Address, type Hex, type Log, type PublicClient } from "viem";
import type { Db } from "../db/client.ts";
import type { KV } from "../infra/kv.ts";
import { K, seasonOf } from "../indexer/elysium.ts";
import type { IndexedLog, LogIndex, LogQuery } from "../indexer/logs.ts";
import { onchainClubId } from "../markets/catalog.ts";
import { TEST_MARKETS } from "../markets/test-markets.ts";
import { clubOracleAbi, erc20Abi, liquidityPoolAbi, perpEngineAbi } from "../chain/abi.ts";
import { DEPLOY, HIP3, PRICE, RESULTS, TIER2 } from "../spec/params.ts";
import { fanLeaguesAbi, rankMembers } from "../services/leagues.ts";
import { startingPrice, startingRating } from "./data.ts";
import { PLAY_WINDOW } from "../services/match-state.ts";

/**
 * The app's desk data (B§8, N-116): what the dashboard shows, read from the tables, the indexer
 * and the deployed contracts. Read-only: nothing here holds a key or sends a transaction. The
 * browser signs and sends its own transactions (POST /v1/orders for trades).
 */
export interface DeskAddresses {
  oracle: Address;
  engine: Address;
  pool: Address;
  usdc: Address;
  clbr?: Address;
  staking?: Address;
  votes?: Address;
  leagues?: Address;
  timelock?: Address;
}
export interface DeskDeps {
  db: Db;
  kv: KV;
  client: PublicClient;
  chainId: number;
  addr: DeskAddresses;
  /** first block of the deployment (logs are read from here) */
  fromBlock: bigint;
  /** test chains: the e2e test markets can be opened in the club terminal by id (N-109) */
  testMarkets: boolean;
  /** Tier 1 flagships deployed on Hyperliquid (docs/HIP3.md) */
  tier1Live?: boolean;
  /** the worker's log index (src/indexer/logs.ts): account history without a full log scan */
  logIndex?: LogIndex;
  now?: () => number;
}

const stakingAbi = parseAbi([
  "function staked(address) view returns (uint256)",
  "function totalStaked() view returns (uint256)",
  "function lastStakeAt(address) view returns (uint256)",
  "function STAKE_LOCK() view returns (uint256)",
  "function tierCount() view returns (uint256)",
  "function tiers(uint256) view returns (uint256 minStake, uint256 discountBps)",
  "function feeDiscountBps(address) view returns (uint256)",
  "function pendingRebate(address) view returns (uint256)",
  "event Staked(address indexed user, uint256 amount)",
  "event Unstaked(address indexed user, uint256 amount)",
  "event RebateClaimed(address indexed user, uint256 amount)",
]);
const votesAbi = parseAbi([
  "function roundCount() view returns (uint256)",
  "function rounds(uint256) view returns (bytes32 month, bytes32 clubId, uint256 volume30d, uint64 snapshot, uint64 endsAt, uint256 forStake, uint256 againstStake, bool finalized, bool passed)",
  "function voted(uint256, address) view returns (bool)",
  "event Voted(uint256 indexed id, address indexed voter, bool support, uint256 weight)",
]);
const leaguesExtraAbi = parseAbi(["function isMember(uint256, address) view returns (bool)"]);
const engineExtraAbi = parseAbi([
  "function maintenanceBps() view returns (uint256)",
  "function maxFundingPerDay1e18() view returns (uint256)",
  "function OPEN_FEE_BPS() view returns (uint256)",
  "function MAX_LEVERAGE_1E2() view returns (uint256)",
  "function LIQUIDATION_BOUNTY_BPS() view returns (uint256)",
  "function MAX_CLUB_EXPOSURE_BPS() view returns (uint256)",
  "function MAX_SPORT_EXPOSURE_BPS() view returns (uint256)",
]);
const poolExtraAbi = parseAbi([
  "function totalShares() view returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
  "function MAX_WINDOW() view returns (uint256)",
]);
const oracleExtraAbi = parseAbi(["function MIN_POST_INTERVAL() view returns (uint256)", "function MAX_LOCK() view returns (uint256)"]);

/** Multicall3, at its usual address on both chains (checked on 46630 with cast code) */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
/**
 * A fixture still in play: live, and kicked off within the longest a game lasts (a day; test cricket six,
 * the match lock's cap). Older "live" fixtures are waiting for sources that never reported, not in play.
 */
const IN_PLAY = sql`status = 'live' and start_ts > now() - ${PLAY_WINDOW}`;
const multicall3EthAbi = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
const USDC = 6;
const usd = (v: bigint) => Number(formatUnits(v, USDC));
const tok = (v: bigint) => Number(formatUnits(v, 18));
const px8 = (v: bigint) => Number(formatUnits(v, 8));
/** size (1e18) × px (1e8) / 1e20 = USDC (1e6), as the engine computes it */
const notionalOf = (size: bigint, px: bigint) => usd((size * px) / 10n ** 20n);

export type ClubStatus = "Open" | "Live" | "Hold";
export interface BoardClub {
  id: string;
  name: string;
  ticker: string;
  league: string;
  sport: string;
  tier: number;
  rating: number;
  formPrice: number;
  /** the price the Elysium oracle holds (0 if never posted) */
  mark: number;
  markUpdatedAt: number | null;
  change: number;
  lastResult: string | null;
  /** the fixture of the last applied result (GET /v1/results/:fixtureId has its reports) */
  lastFixtureId: string | null;
  volume30d: number;
  openInterest: number;
  /** Elysium notional on each side now (USDC): the skew sets the rate between sides (B§7) */
  longOI: number;
  shortOI: number;
  status: ClubStatus;
  /** the match lock (N-091), unix seconds; null if none set */
  lock: { start: number; end: number; active: boolean } | null;
  held: boolean;
  nextFixture: { id: string; opponent: string | null; startTs: string; home: boolean } | null;
  history: { ts: number; price: number; result: string | null }[];
  test?: boolean;
}

interface Cached<T> {
  at: number;
  value: Promise<T>;
}

/** the RPC's widest getLogs range for a query with several values in one topic position */
const LOG_WINDOW = 100_000n;

export class DeskReader {
  private cache = new Map<string, Cached<unknown>>();
  /** block number → timestamp; blocks never change once read */
  private blockTimes = new Map<bigint, number>();
  constructor(private d: DeskDeps) {}
  /**
   * getLogs over the deployment's whole range, in windows of 100,000 blocks: the RPC refuses a
   * wider range for a query with several values in one topic position (several events, say).
   */
  private readonly scan = (async (p: { fromBlock?: bigint; toBlock?: bigint }) => {
    const to = p.toBlock ?? (await this.d.client.getBlockNumber());
    const parts: Promise<unknown[]>[] = [];
    for (let a = p.fromBlock ?? this.d.fromBlock; a <= to; a += LOG_WINDOW) {
      const b = a + LOG_WINDOW - 1n < to ? a + LOG_WINDOW - 1n : to;
      // the last window reads to "latest": an RPC node a block behind refuses a range past its head
      const last = b === to && p.toBlock === undefined;
      parts.push(this.d.client.getLogs({ ...p, fromBlock: a, ...(last ? {} : { toBlock: b }) } as never) as Promise<unknown[]>);
    }
    return (await Promise.all(parts)).flat();
  }) as unknown as PublicClient["getLogs"];
  /**
   * The logs a query asks for: from the log index up to its last block, then the chain after it (one
   * call while the index is current). A full scan when the index can't answer.
   */
  private readonly logs = (async (p: LogQuery) => {
    const got = await this.d.logIndex?.read(p).catch(() => null);
    if (!got) return this.scan(p as never);
    for (const l of got.logs) if (l.time) this.blockTimes.set(l.blockNumber!, l.time);
    // lagging (no sync in the last minute): the blocks after it are read in windows
    if (this.now() - got.syncedAt >= 60_000) return [...got.logs, ...((await this.scan({ ...p, fromBlock: got.last + 1n } as never)) as unknown as IndexedLog[])];
    // current: the few blocks after it, one call to "latest" shared by every query for 2 s
    const from = got.last + 1n;
    const raw = await this.cached(`tail:${from}`, 2_000, () => this.d.client.getLogs({ address: this.d.logIndex!.addresses, fromBlock: from } as never) as Promise<Log[]>);
    const events = p.events ?? (p.event ? [p.event] : []);
    const mine = raw.filter((l) => l.address.toLowerCase() === p.address.toLowerCase());
    return [...got.logs, ...(parseEventLogs({ abi: events, logs: mine as never, args: p.args as never, strict: true }) as unknown as IndexedLog[])];
  }) as unknown as PublicClient["getLogs"];
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private cached<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
    const c = this.cache.get(key) as Cached<T> | undefined;
    if (c && this.now() - c.at < ttlMs) return c.value;
    const value = f();
    this.cache.set(key, { at: this.now(), value });
    value.catch(() => this.cache.delete(key));
    return value;
  }

  // ── markets ──

  /** every active club (and, on test chains, the priced e2e test markets), with chain state */
  board(): Promise<BoardClub[]> {
    return this.cached("board", 10_000, () => this.loadBoard().then((b) => (this.lastBoard = b)));
  }
  /** the last board loaded, for names and tickers only (an account load doesn't wait for a fresh one) */
  private lastBoard?: BoardClub[];

  private async loadBoard(): Promise<BoardClub[]> {
    const { db } = this.d;
    const rows = (await db.execute(sql`select id, sport, name, ticker, league, tier from clubs where active order by sport, name`)) as unknown as {
      id: string;
      sport: string;
      name: string;
      ticker: string;
      league: string;
      tier: number;
    }[];
    // the chain state of every club, read while the database queries below run
    const tests = this.d.testMarkets ? [...TEST_MARKETS] : [];
    const chainP = this.chainState([...rows.map((r) => r.id), ...tests]);
    chainP.catch(() => {});
    const since = new Date(this.now() - 120 * 86_400_000).toISOString();
    // the last two rating rows per club (price and change) and 120 days of history for the charts
    const hist = (await db.execute(sql`
      select r.club_id, r.ts, r.rating, r.form_price, res.home_score, res.away_score
      from ratings r left join results res on res.fixture_id = r.result_id
      where r.ts >= ${since} and r.form_price is not null order by r.club_id, r.ts, res.apply_seq nulls first`)) as unknown as {
      club_id: string;
      ts: Date;
      rating: string;
      form_price: string;
      home_score: number | null;
      away_score: number | null;
    }[];
    const byClub = new Map<string, { ts: number; price: number; rating: number; result: string | null }[]>();
    for (const h of hist) {
      const l = byClub.get(h.club_id) ?? [];
      l.push({ ts: new Date(h.ts).getTime(), price: Number(h.form_price), rating: Number(h.rating), result: h.home_score == null ? null : `${h.home_score} – ${h.away_score}` });
      byClub.set(h.club_id, l);
    }
    const last2 = (await db.execute(sql`
      select c.id club_id, x.rating, x.form_price, x.ts, x.rn, x.home_score, x.away_score, x.result_id
      from clubs c cross join lateral (
        select r.rating, r.form_price, r.ts, res.home_score, res.away_score, r.result_id,
               row_number() over (order by r.ts desc, res.apply_seq desc nulls last) rn
        from ratings r left join results res on res.fixture_id = r.result_id
        where r.club_id = c.id and r.form_price is not null
        order by r.ts desc, res.apply_seq desc nulls last limit 2) x
      where c.active`)) as unknown as {
      club_id: string;
      rating: string;
      form_price: string;
      ts: Date;
      rn: number;
      home_score: number | null;
      away_score: number | null;
      result_id: string | null;
    }[];
    const latest = new Map<string, { rating: number; price: number; prev?: number; result: string | null; ts: number; fixtureId: string | null }>();
    for (const r of last2.sort((a, b) => Number(a.rn) - Number(b.rn))) {
      const cur = latest.get(r.club_id);
      if (Number(r.rn) === 1) latest.set(r.club_id, { rating: Number(r.rating), price: Number(r.form_price), result: r.home_score == null ? null : `${r.home_score} – ${r.away_score}`, ts: new Date(r.ts).getTime(), fixtureId: r.result_id });
      else if (cur) cur.prev = Number(r.form_price);
    }
    const next = (await db.execute(sql`
      select distinct on (club) club, id, home, away, start_ts from (
        select home club, id, home, away, start_ts from fixtures where status = 'scheduled' and start_ts >= now()
        union all select away club, id, home, away, start_ts from fixtures where status = 'scheduled' and start_ts >= now()) f
      order by club, start_ts`)) as unknown as { club: string; id: string; home: string; away: string; start_ts: Date }[];
    const nextBy = new Map(next.map((n) => [n.club, n]));
    const live = (await db.execute(sql`select home, away from fixtures where ${IN_PLAY}`)) as unknown as { home: string; away: string }[];
    const liveSet = new Set(live.flatMap((l) => [l.home, l.away]));

    const chain = await chainP;
    const volume = await this.volumes();
    const out: BoardClub[] = rows.map((c) => {
      const l = latest.get(c.id);
      const s = chain.get(c.id);
      const n = nextBy.get(c.id);
      const price = l?.price ?? startingPrice(c.sport);
      const status: ClubStatus = s?.held ? "Hold" : s?.lock?.active || liveSet.has(c.id) ? "Live" : "Open";
      return {
        id: c.id,
        name: c.name,
        ticker: c.ticker,
        league: c.league,
        sport: c.sport,
        tier: c.tier,
        rating: l?.rating ?? startingRating(),
        formPrice: price,
        mark: s?.px ?? 0,
        markUpdatedAt: s?.updatedAt ?? null,
        change: l?.prev ? (price / l.prev - 1) * 100 : 0,
        lastResult: l?.result ?? null,
        lastFixtureId: l?.fixtureId ?? null,
        volume30d: volume.get(onchainClubId(c.id).toLowerCase()) ?? 0,
        openInterest: s?.oi ?? 0,
        longOI: s?.long ?? 0,
        shortOI: s?.short ?? 0,
        status,
        lock: s?.lock ?? null,
        held: s?.held ?? false,
        nextFixture: n ? { id: n.id, opponent: n.home === c.id ? n.away : n.home, startTs: new Date(n.start_ts).toISOString(), home: n.home === c.id } : null,
        history: (byClub.get(c.id) ?? []).map(({ ts, price, result }) => ({ ts, price, result })),
      };
    });
    // e2e test markets that hold a price (test chains only): reachable in the club terminal by id
    for (const id of tests) {
      const s = chain.get(id);
      if (!s?.px) continue;
      out.push({
        id,
        name: `Test market ${id.slice(9)}`,
        ticker: `T${id.slice(9)}`,
        league: "TEST",
        sport: "test",
        tier: 2,
        rating: startingRating(),
        formPrice: s.px,
        mark: s.px,
        markUpdatedAt: s.updatedAt,
        change: 0,
        lastResult: null,
        lastFixtureId: null,
        volume30d: volume.get(onchainClubId(id).toLowerCase()) ?? 0,
        openInterest: s.oi,
        longOI: s.long,
        shortOI: s.short,
        status: s.held ? "Hold" : s.lock?.active ? "Live" : "Open",
        lock: s.lock,
        held: s.held,
        nextFixture: null,
        history: s.updatedAt ? [{ ts: s.updatedAt * 1000, price: s.px, result: null }] : [],
        test: true,
      });
    }
    return out;
  }

  /** oracle price, hold, lock and open interest per club, in a few multicalls */
  private async chainState(ids: string[]) {
    const { client, addr } = this.d;
    const keys = ids.map((id) => onchainClubId(id));
    const contracts = keys.flatMap((k) => [
      { address: addr.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [k] },
      { address: addr.oracle, abi: clubOracleAbi, functionName: "lockOf", args: [k] },
      { address: addr.engine, abi: perpEngineAbi, functionName: "markets", args: [k] },
    ]);
    const res = await client.multicall({ contracts: contracts as never, allowFailure: true, batchSize: 1 << 16, multicallAddress: MULTICALL3 });
    const nowS = Math.floor(this.now() / 1000);
    const m = new Map<string, { px: number; updatedAt: number | null; held: boolean; lock: BoardClub["lock"]; oi: number; long: number; short: number }>();
    ids.forEach((id, i) => {
      const [p, l, mk] = [res[3 * i], res[3 * i + 1], res[3 * i + 2]] as { status: string; result?: unknown }[];
      const [pxRaw, upd, held] = (p?.status === "success" ? p.result : [0n, 0n, false]) as [bigint, bigint, boolean];
      const [start, end] = (l?.status === "success" ? l.result : [0n, 0n]) as [bigint, bigint];
      const mr = (mk?.status === "success" ? mk.result : []) as bigint[];
      const lock = start > 0n ? { start: Number(start), end: Number(end), active: nowS >= Number(start) && nowS < Number(end) } : null;
      const long = mr.length ? notionalOf(mr[2] as bigint, pxRaw) : 0;
      const short = mr.length ? notionalOf(mr[3] as bigint, pxRaw) : 0;
      m.set(id, { px: px8(pxRaw), updatedAt: upd ? Number(upd) : null, held, lock, oi: long + short, long, short });
    });
    return m;
  }

  /** 30-day traded notional per on-chain club id, from the indexer's daily totals (B§2) */
  private async volumes() {
    const v = new Map<string, number>();
    const today = this.now();
    for (let i = 0; i < DEPLOY.promotionVolumeWindowDays; i++) {
      const day = new Date(today - i * 86_400_000).toISOString().slice(0, 10);
      for (const [club, n] of await this.d.kv.zrevrange(K.volumeDay(day), 0, -1)) v.set(club.toLowerCase(), (v.get(club.toLowerCase()) ?? 0) + n);
    }
    return v;
  }

  /** one club: board data, the full history with results, live score, supporters and recent results */
  async club(id: string) {
    const b = (await this.board()).find((c) => c.id === id);
    if (!b) return null;
    const { db, kv } = this.d;
    const hist = (await db.execute(sql`
      select r.ts, r.rating, r.form_price, res.home_score, res.away_score, f.home, f.away, r.result_id
      from ratings r left join results res on res.fixture_id = r.result_id left join fixtures f on f.id = r.result_id
      where r.club_id = ${id} and r.form_price is not null order by r.ts desc, res.apply_seq desc nulls last limit 400`)) as unknown as {
      ts: Date;
      rating: string;
      form_price: string;
      home_score: number | null;
      away_score: number | null;
      home: string | null;
      away: string | null;
      result_id: string | null;
    }[];
    const history = hist.reverse().map((h) => ({ ts: new Date(h.ts).getTime(), price: Number(h.form_price), rating: Number(h.rating), result: h.home_score == null ? null : `${h.home_score} – ${h.away_score}`, fixtureId: h.result_id, home: h.home, away: h.away }));
    const season = seasonOf(Math.floor(this.now() / 1000));
    const supporters = await kv.zrevrange(K.supporters(onchainClubId(id), season), 0, 19);
    const live = await this.liveFor(id);
    return { ...b, history, supporters: supporters.map(([wallet, notional], i) => ({ rank: i + 1, wallet, notional })), live };
  }

  /** the live fixture of a club (fixtures table) with the live score page's banner, if any */
  async liveFor(id: string) {
    const { db, kv } = this.d;
    const [f] = (await db.execute(sql`select f.id, f.home, f.away, f.start_ts, h.name hn, a.name an from fixtures f left join clubs h on h.id = f.home left join clubs a on a.id = f.away
      where f.status = 'live' and (f.home = ${id} or f.away = ${id}) order by f.start_ts desc limit 1`)) as unknown as { id: string; home: string; away: string; start_ts: Date; hn: string; an: string }[];
    if (!f) return null;
    const raw = await kv.get(`clubora:live:${f.hn}|${f.an}`);
    const banner = raw ? (JSON.parse(raw) as { homeScore: string; awayScore: string; clock: string }) : null;
    return { fixtureId: f.id, home: f.home, away: f.away, startTs: new Date(f.start_ts).toISOString(), homeScore: banner?.homeScore ?? null, awayScore: banner?.awayScore ?? null, clock: banner?.clock ?? null };
  }

  // ── published parameters ──

  params() {
    return this.cached("params", 60_000, async () => {
      const { client, addr } = this.d;
      const r = (address: Address, abi: unknown, functionName: string, args: unknown[] = []) => ({ address, abi, functionName, args });
      const calls = [
        r(addr.engine, engineExtraAbi, "maintenanceBps"),
        r(addr.engine, engineExtraAbi, "maxFundingPerDay1e18"),
        r(addr.engine, engineExtraAbi, "OPEN_FEE_BPS"),
        r(addr.engine, engineExtraAbi, "MAX_LEVERAGE_1E2"),
        r(addr.engine, engineExtraAbi, "LIQUIDATION_BOUNTY_BPS"),
        r(addr.engine, engineExtraAbi, "MAX_CLUB_EXPOSURE_BPS"),
        r(addr.engine, engineExtraAbi, "MAX_SPORT_EXPOSURE_BPS"),
        r(addr.pool, poolExtraAbi, "MAX_WINDOW"),
        r(addr.oracle, oracleExtraAbi, "MIN_POST_INTERVAL"),
        r(addr.oracle, oracleExtraAbi, "MAX_LOCK"),
      ];
      const res = (await client.multicall({ contracts: calls as never, allowFailure: false, multicallAddress: MULTICALL3 })) as bigint[];
      const tiers: { minStake: number; discountBps: number }[] = [];
      let stakeLockS = 0;
      if (addr.staking) {
        const n = (await client.readContract({ address: addr.staking, abi: stakingAbi, functionName: "tierCount" })) as bigint;
        for (let i = 0n; i < n; i++) {
          const [minStake, discountBps] = (await client.readContract({ address: addr.staking, abi: stakingAbi, functionName: "tiers", args: [i] })) as [bigint, bigint];
          tiers.push({ minStake: tok(minStake), discountBps: Number(discountBps) });
        }
        stakeLockS = Number(await client.readContract({ address: addr.staking, abi: stakingAbi, functionName: "STAKE_LOCK" }));
      }
      const [mm, ratePerDay, fee, lev, bounty, clubCap, sportCap, maxWindow, postInterval, maxLock] = res;
      // the deployed timelock's delay (0 s on the test chain; the spec's 48 h on mainnet)
      const timelockSeconds = addr.timelock ? Number(await client.readContract({ address: addr.timelock, abi: parseAbi(["function getMinDelay() view returns (uint256)"]), functionName: "getMinDelay" })) : TIER2.timelockSeconds;
      return {
        chainId: this.d.chainId,
        addresses: addr,
        tier2: {
          maintenanceBps: Number(mm),
          maxRatePerDay: Number(ratePerDay) / 1e18,
          openFeeBps: Number(fee),
          maxLeverage: Number(lev) / 100,
          liquidationBountyBps: Number(bounty),
          maxClubExposureBps: Number(clubCap),
          maxSportExposureBps: Number(sportCap),
          withdrawWindowMaxS: Number(maxWindow),
          minPostIntervalS: Number(postInterval),
          maxLockS: Number(maxLock),
          timelockSeconds,
        },
        tier1: { maxLeverage: HIP3.maxLeverage, oiCapPerClubUsd: HIP3.oiCapPerClubUsd, fundingMultiplier: HIP3.fundingMultiplier, oraclePushIntervalMs: HIP3.oraclePushIntervalMs, live: !!this.d.tier1Live },
        results: { quorumAgree: RESULTS.quorumAgree, quorumOf: RESULTS.quorumOf, confirmWindowS: RESULTS.confirmWindowMs / 1000, pushClampPct: PRICE.perUpdateClamp * 100 },
        staking: { tiers, stakeLockS },
        priceScale: PRICE.scale,
      };
    });
  }

  // ── one wallet ──

  async account(wallet: Address) {
    const { client, addr, fromBlock } = this.d;
    const w = wallet.toLowerCase() as Address;
    const r = (address: Address, abi: unknown, functionName: string, args: unknown[] = []) => ({ address, abi, functionName, args });
    const calls = [
      r(addr.usdc, erc20Abi, "balanceOf", [w]),
      r(addr.pool, poolExtraAbi, "sharesOf", [w]),
      r(addr.pool, liquidityPoolAbi, "nav"),
      r(addr.pool, poolExtraAbi, "totalShares"),
      ...(addr.clbr ? [r(addr.clbr, erc20Abi, "balanceOf", [w])] : []),
      ...(addr.staking
        ? [r(addr.staking, stakingAbi, "staked", [w]), r(addr.staking, stakingAbi, "lastStakeAt", [w]), r(addr.staking, stakingAbi, "pendingRebate", [w]), r(addr.staking, stakingAbi, "feeDiscountBps", [w])]
        : []),
      r(MULTICALL3, multicall3EthAbi, "getEthBalance", [w]),
    ];
    // round 1, side by side: the wallet's balances (one multicall), its opens, its withdrawal requests, the board
    const [res, opened, queuedReqs, board] = await Promise.all([
      client.multicall({ contracts: calls as never, allowFailure: false, multicallAddress: MULTICALL3 }) as Promise<bigint[]>,
      this.logs({ address: addr.engine, event: parseAbiItem("event Opened(uint256 indexed posId, address indexed owner, bytes32 indexed clubId, bool long, uint256 collateral, uint256 size, uint256 notional, uint256 fee)"), args: { owner: w }, fromBlock }),
      this.logs({ address: addr.pool, event: parseAbiItem("event WithdrawQueued(uint256 indexed requestId, address indexed lp, uint256 shares, uint256 windowCount)"), args: { lp: w }, fromBlock }),
      this.lastBoard ?? this.board(),
    ]);
    const [usdcBal, shares, nav, totalShares] = res as [bigint, bigint, bigint, bigint];
    let i = 4;
    const clbr = addr.clbr ? res[i++]! : 0n;
    const [staked, lastStakeAt, rebate, discount] = addr.staking ? [res[i++]!, res[i++]!, res[i++]!, res[i++]!] : [0n, 0n, 0n, 0n];
    const eth = res[i++]!;

    // positions: the wallet's opens, then what became of each
    const posIds = opened.map((l) => l.args.posId!);
    const ends = posIds.length
      ? await this.logs({ address: addr.engine, events: [parseAbiItem("event Closed(uint256 indexed posId, int256 equity, uint256 paid)"), parseAbiItem("event Liquidated(uint256 indexed posId, address indexed keeper, uint256 remaining, uint256 bounty)"), parseAbiItem("event CloseQueued(uint256 indexed posId, address indexed owner, bytes32 indexed clubId)")], args: { posId: posIds } as never, fromBlock })
      : [];
    const endBy = new Map<string, { kind: string; paid?: bigint; block: bigint; tx: Hex }[]>();
    for (const e of ends as unknown as { eventName: string; args: { posId: bigint; paid?: bigint; remaining?: bigint; bounty?: bigint }; blockNumber: bigint; transactionHash: Hex }[]) {
      const l = endBy.get(String(e.args.posId)) ?? [];
      l.push({ kind: e.eventName, paid: e.eventName === "Closed" ? e.args.paid : e.eventName === "Liquidated" ? e.args.remaining! - e.args.bounty! : undefined, block: e.blockNumber, tx: e.transactionHash });
      endBy.set(String(e.args.posId), l);
    }
    const clubByKey = new Map(board.map((c) => [onchainClubId(c.id).toLowerCase(), c]));
    const open = opened.filter((l) => !endBy.get(String(l.args.posId))?.some((e) => e.kind !== "CloseQueued"));
    // round 2: every open position, the pool share value and the withdrawal requests, in one multicall;
    // the rest of the history side by side
    const eqCalls = open.flatMap((l) => [r(addr.engine, perpEngineAbi, "equityOf", [l.args.posId]), r(addr.engine, perpEngineAbi, "positions", [l.args.posId])]);
    const reqIds = queuedReqs.map((l) => l.args.requestId!);
    const more = [
      ...(shares > 0n ? [r(addr.pool, poolExtraAbi, "previewRedeem", [shares])] : []),
      ...reqIds.flatMap((id) => [r(addr.pool, liquidityPoolAbi, "requests", [id]), r(addr.pool, liquidityPoolAbi, "withdrawReady", [id])]),
    ];
    const timeOf = async (b: bigint) => {
      if (!this.blockTimes.has(b)) this.blockTimes.set(b, Number((await client.getBlock({ blockNumber: b })).timestamp));
      return this.blockTimes.get(b)!;
    };
    const [round2, otherLogs] = await Promise.all([
      eqCalls.length + more.length ? (client.multicall({ contracts: [...eqCalls, ...more] as never, allowFailure: false, multicallAddress: MULTICALL3 }) as Promise<unknown[]>) : Promise.resolve([] as unknown[]),
      this.historyLogs(w),
    ]);
    // the block times the index didn't hold (only blocks after its last), side by side
    const blocks = [...opened, ...(ends as unknown as IndexedLog[]), ...otherLogs.flatMap((x) => x.logs)].map((l) => l.blockNumber!);
    await Promise.all([...new Set(blocks)].filter((b) => !this.blockTimes.has(b)).map(timeOf));
    const eqRes = round2.slice(0, eqCalls.length);
    let m = eqCalls.length;
    const shareValue = shares > 0n ? (round2[m++] as bigint) : 0n;
    const reqState = reqIds.map(() => ({ req: round2[m++] as [Address, bigint, bigint, boolean], ready: round2[m++] as boolean }));
    const positions = [];
    for (const [k, l] of open.entries()) {
      const equity = eqRes[2 * k] as bigint;
      const p = eqRes[2 * k + 1] as [Address, Hex, boolean, bigint, bigint, bigint, bigint];
      const club = clubByKey.get(l.args.clubId!.toLowerCase());
      const queued = endBy.get(String(l.args.posId))?.some((e) => e.kind === "CloseQueued") ?? false;
      positions.push({
        posId: String(l.args.posId),
        clubId: club?.id ?? l.args.clubId!,
        long: l.args.long!,
        collateral: usd(p[3]),
        size: tok(p[4]),
        entryNotional: usd(p[5]),
        entryPrice: p[4] > 0n ? usd(p[5]) / tok(p[4]) : 0,
        fee: usd(l.args.fee!),
        equity: usd(equity),
        pnl: usd(equity) - usd(p[3]),
        openedAt: await timeOf(l.blockNumber),
        queued,
        tx: l.transactionHash,
      });
    }

    const history = await this.history(opened as never, endBy, clubByKey, timeOf, otherLogs);
    const requests = await this.withdrawals(queuedReqs as never, reqState);
    return {
      wallet: w,
      eth: tok(eth),
      usdc: usd(usdcBal),
      clbr: tok(clbr),
      staked: tok(staked),
      lastStakeAt: Number(lastStakeAt),
      pendingRebate: usd(rebate),
      feeDiscountBps: Number(discount),
      pool: { nav: usd(nav), totalShares: totalShares.toString(), shares: shares.toString(), shareValue: usd(shareValue), requests },
      positions,
      history,
    };
  }

  /** the wallet's withdrawal requests that are not done yet, with their state (read in the account's round 2) */
  private async withdrawals(logs: { args: { requestId: bigint } }[], state: { req: [Address, bigint, bigint, boolean]; ready: boolean }[]) {
    const { client, addr } = this.d;
    const undone = logs.map((l, k) => ({ id: l.args.requestId, sharesLeft: state[k]!.req[1], done: state[k]!.req[3], ready: state[k]!.ready })).filter((x) => !x.done);
    const values = await Promise.all(undone.map((x) => (x.sharesLeft > 0n ? (client.readContract({ address: addr.pool, abi: poolExtraAbi, functionName: "previewRedeem", args: [x.sharesLeft] }) as Promise<bigint>) : Promise.resolve(0n))));
    return undone.map((x, k) => ({ requestId: String(x.id), shares: x.sharesLeft.toString(), value: usd(values[k]!), ready: x.ready }));
  }

  /** the wallet's pool, staking, vote and fan league events, read side by side */
  private async historyLogs(w: Address) {
    const { addr, fromBlock } = this.d;
    const q: Promise<{ kind: string; logs: IndexedLog[] }>[] = [
      this.logs({ address: addr.pool, events: [parseAbiItem("event Deposit(address indexed lp, uint256 usdc, uint256 shares)"), parseAbiItem("event Withdraw(address indexed lp, uint256 shares, uint256 usdc)"), parseAbiItem("event WithdrawQueued(uint256 indexed requestId, address indexed lp, uint256 shares, uint256 windowCount)")], args: { lp: w } as never, fromBlock }).then((logs) => ({ kind: "pool", logs: logs as never })),
    ];
    if (addr.staking) q.push(this.logs({ address: addr.staking, events: [stakingAbi[8], stakingAbi[9], stakingAbi[10]] as never, args: { user: w } as never, fromBlock }).then((logs) => ({ kind: "staking", logs: logs as never })));
    if (addr.votes) q.push(this.logs({ address: addr.votes, event: votesAbi[3] as never, args: { voter: w } as never, fromBlock }).then((logs) => ({ kind: "votes", logs: logs as never })));
    if (addr.leagues) q.push(this.logs({ address: addr.leagues, events: fanLeaguesAbi.filter((x) => x.type === "event"), args: { member: w } as never, fromBlock }).then((logs) => ({ kind: "leagues", logs: logs as never })));
    return Promise.all(q);
  }

  /** the wallet's on-chain activity, newest first */
  private async history(
    opened: { args: { posId: bigint; clubId: Hex; long: boolean; collateral: bigint; fee: bigint; notional: bigint }; blockNumber: bigint; transactionHash: Hex }[],
    endBy: Map<string, { kind: string; paid?: bigint; block: bigint; tx: Hex }[]>,
    clubByKey: Map<string, BoardClub>,
    timeOf: (b: bigint) => Promise<number>,
    other: { kind: string; logs: IndexedLog[] }[],
  ) {
    const of = (kind: string) => other.find((x) => x.kind === kind)?.logs ?? [];
    const items: { id: string; time: number; type: string; amount: number; detail: string; tx: Hex }[] = [];
    const tick = (k: Hex) => clubByKey.get(k.toLowerCase())?.ticker ?? "market";
    for (const o of opened) {
      const t = tick(o.args.clubId);
      items.push({ id: `${o.transactionHash}:open`, time: await timeOf(o.blockNumber), type: "Position opened", amount: -usd(o.args.collateral + o.args.fee), detail: `${o.args.long ? "LONG" : "SHORT"} ${t} · ${(Number(o.args.notional) / Number(o.args.collateral)).toFixed(1)}× · fee ${usd(o.args.fee).toFixed(2)} USDC`, tx: o.transactionHash });
      for (const e of endBy.get(String(o.args.posId)) ?? []) {
        const type = e.kind === "Closed" ? "Position closed" : e.kind === "Liquidated" ? "Liquidation" : "Close queued";
        const detail = e.kind === "CloseQueued" ? `${t} · settles after the result at the post-result price` : `${t} · paid ${usd(e.paid ?? 0n).toFixed(2)} USDC`;
        items.push({ id: `${e.tx}:${e.kind}`, time: await timeOf(e.block), type, amount: e.kind === "CloseQueued" ? 0 : usd(e.paid ?? 0n), detail, tx: e.tx });
      }
    }
    const poolEvents = of("pool");
    for (const e of poolEvents as unknown as { eventName: string; args: { usdc?: bigint; shares?: bigint }; blockNumber: bigint; transactionHash: Hex }[]) {
      const type = e.eventName === "Deposit" ? "Pool deposit" : e.eventName === "Withdraw" ? "Pool withdrawal" : "Withdrawal requested";
      const amount = e.eventName === "Deposit" ? -usd(e.args.usdc!) : e.eventName === "Withdraw" ? usd(e.args.usdc!) : 0;
      items.push({ id: `${e.transactionHash}:${e.eventName}`, time: await timeOf(e.blockNumber), type, amount, detail: e.eventName === "WithdrawQueued" ? "Settles after the match and its result window" : "Liquidity pool", tx: e.transactionHash });
    }
    {
      const st = of("staking");
      for (const e of st as unknown as { eventName: string; args: { amount: bigint }; blockNumber: bigint; transactionHash: Hex }[])
        items.push({ id: `${e.transactionHash}:${e.eventName}`, time: await timeOf(e.blockNumber), type: e.eventName === "Staked" ? "CLBR staked" : e.eventName === "Unstaked" ? "CLBR unstaked" : "Staker rebate claimed", amount: e.eventName === "RebateClaimed" ? usd(e.args.amount) : (e.eventName === "Staked" ? -1 : 1) * tok(e.args.amount), detail: e.eventName === "RebateClaimed" ? "USDC" : "CLBR", tx: e.transactionHash });
    }
    {
      const v = of("votes");
      for (const e of v as unknown as { args: { id: bigint; support: boolean; weight: bigint }; blockNumber: bigint; transactionHash: Hex }[])
        items.push({ id: `${e.transactionHash}:vote`, time: await timeOf(e.blockNumber), type: "Promotion vote", amount: 0, detail: `Round ${e.args.id} · ${e.args.support ? "for" : "against"} · ${tok(e.args.weight).toLocaleString("en-US")} CLBR`, tx: e.transactionHash });
    }
    {
      const j = of("leagues");
      for (const e of j as unknown as { eventName: string; args: { id: bigint }; blockNumber: bigint; transactionHash: Hex }[])
        items.push({ id: `${e.transactionHash}:${e.eventName}`, time: await timeOf(e.blockNumber), type: e.eventName === "Joined" ? "Fan league joined" : "Fan league left", amount: 0, detail: `League ${e.args.id}`, tx: e.transactionHash });
    }
    return items.sort((a, b) => b.time - a.time);
  }

  // ── results oracle ──

  /** recent results (applied and held) and live fixtures, newest first */
  async results(limit = 60) {
    const { db } = this.d;
    const rows = (await db.execute(sql`
      select f.id, f.sport, f.home, f.away, f.start_ts, case when f.in_play then 'live' when f.status = 'live' then 'waiting' else f.status end fstatus, res.home_score, res.away_score, res.status, res.quorum_at, res.applied_at
      from (select *, ${IN_PLAY} in_play from fixtures) f left join results res on res.fixture_id = f.id
      where f.in_play or (res.fixture_id is not null and f.start_ts > now() - interval '21 days')
      order by f.in_play desc, coalesce(res.applied_at, res.quorum_at, f.start_ts) desc limit ${limit}`)) as unknown as {
      id: string;
      sport: string;
      home: string;
      away: string;
      start_ts: Date;
      fstatus: string;
      home_score: number | null;
      away_score: number | null;
      status: string | null;
      quorum_at: Date | null;
      applied_at: Date | null;
    }[];
    const board = await this.board();
    const held = new Set(board.filter((c) => c.held).map((c) => c.id));
    const names = new Map(board.map((c) => [c.id, c.name]));
    const banners = new Map<string, { homeScore: string; awayScore: string; clock: string }>();
    for (const r of rows.filter((x) => x.fstatus === "live")) {
      const raw = await this.d.kv.get(`clubora:live:${names.get(r.home)}|${names.get(r.away)}`);
      if (raw) banners.set(r.id, JSON.parse(raw));
    }
    return rows.map((r) => ({
      fixtureId: r.id,
      sport: r.sport,
      home: r.home,
      away: r.away,
      startTs: new Date(r.start_ts).toISOString(),
      state: held.has(r.home) || held.has(r.away) ? "held" : r.fstatus === "live" ? "live" : r.applied_at ? "applied" : r.quorum_at ? "confirming" : "pending",
      homeScore: r.home_score ?? (banners.has(r.id) ? Number(banners.get(r.id)!.homeScore) : null),
      awayScore: r.away_score ?? (banners.has(r.id) ? Number(banners.get(r.id)!.awayScore) : null),
      clock: banners.get(r.id)?.clock ?? null,
      quorumAt: r.quorum_at ? new Date(r.quorum_at).toISOString() : null,
      appliedAt: r.applied_at ? new Date(r.applied_at).toISOString() : null,
    }));
  }

  // ── fan hub ──

  async promotion(wallet?: Address) {
    const { client, addr } = this.d;
    const board = await this.board();
    const nominees = board
      .filter((c) => c.tier === 2 && !c.test)
      .sort((a, b) => b.volume30d - a.volume30d || a.name.localeCompare(b.name))
      .slice(0, 8)
      .map((c) => ({ clubId: c.id, volume30d: c.volume30d }));
    const rounds = [];
    if (addr.votes) {
      const n = Number(await client.readContract({ address: addr.votes, abi: votesAbi, functionName: "roundCount" }));
      const byKey = new Map(board.map((c) => [onchainClubId(c.id).toLowerCase(), c.id]));
      for (let i = Math.max(0, n - 12); i < n; i++) {
        const [month, clubId, volume30d, snapshot, endsAt, forStake, againstStake, finalized, passed] = (await client.readContract({ address: addr.votes, abi: votesAbi, functionName: "rounds", args: [BigInt(i)] })) as [Hex, Hex, bigint, bigint, bigint, bigint, bigint, boolean, boolean];
        const voted = wallet ? ((await client.readContract({ address: addr.votes, abi: votesAbi, functionName: "voted", args: [BigInt(i), wallet] })) as boolean) : false;
        rounds.push({
          id: i,
          month: Buffer.from(month.slice(2), "hex").toString("utf8").replace(/\0+$/, ""),
          clubId: byKey.get(clubId.toLowerCase()) ?? clubId,
          volume30d: usd(volume30d),
          snapshot: Number(snapshot),
          endsAt: Number(endsAt),
          open: !finalized && Number(endsAt) > Math.floor(this.now() / 1000),
          forStake: tok(forStake),
          againstStake: tok(againstStake),
          finalized,
          passed,
          voted,
        });
      }
    }
    return { nominees, rounds };
  }

  async leagues(wallet?: Address) {
    const { client, addr, kv, fromBlock } = this.d;
    if (!addr.leagues) return [];
    const n = Number(await client.readContract({ address: addr.leagues, abi: fanLeaguesAbi, functionName: "leagueCount" }));
    const out = [];
    for (let i = 0; i < n; i++) {
      const [creator, name, season, , members] = (await client.readContract({ address: addr.leagues, abi: fanLeaguesAbi, functionName: "leagues", args: [BigInt(i)] })) as [Address, string, Hex, Address, number];
      const joined = wallet ? ((await client.readContract({ address: addr.leagues, abi: leaguesExtraAbi, functionName: "isMember", args: [BigInt(i), wallet] })) as boolean) : false;
      if (wallet && !joined) continue;
      const s = Buffer.from(season.slice(2), "hex").toString("utf8").replace(/\0+$/, "");
      const logs = await this.logs({ address: addr.leagues, events: fanLeaguesAbi.filter((x) => x.type === "event"), args: { id: BigInt(i) } as never, fromBlock });
      const set = new Set<string>();
      for (const l of logs as unknown as { eventName: string; args: { member: string } }[]) l.eventName === "Joined" ? set.add(l.args.member) : set.delete(l.args.member);
      out.push({ id: String(i), creator, name, season: s, members, joined, ranking: await rankMembers(kv, s, [...set]) });
    }
    return out;
  }
}
