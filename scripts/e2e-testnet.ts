/**
 * End-to-end check of the Elysium contracts on the test-only chain 46630 (docs/TESTNET.md §4),
 * with the test USDC, on a fresh e2e test market each run ("test:e2e-1" .. "test:e2e-50", listed on
 * test chains only; N-109), so a run never depends on the one before.
 * It goes through the owner-approved protections (SPEC_NOTES N-091, N-092) as well as trading:
 * LP deposit; two longs and a short at 2x; close the short; ClubOracle refuses a second post within
 * its interval and a move above 15%; a match lock: new opens refused, a close queued; the result
 * price (down 15%) posted, the lock released, the queued close settled at the post-result price
 * (below what the frozen price would have paid); 15% steps, one post interval apart, until the
 * other long is liquidatable; the keeper liquidates it; LP withdraw. It uses the deployed post
 * interval (N-105): 30 s by default on test chains, so a run takes a few minutes. Prints PASS or FAIL for each step. Test chain only.
 *
 * Wallets (keystore passwords at hidden prompts): clubora-deployer trades and provides liquidity
 * and sends the oracle transactions, clubora-signer-a signs, signer B is the signer B service when
 * ORACLE_SIGNER_B_URL is set (else clubora-signer-b), clubora-liquidator runs the keepers. If the
 * worker's own keepers (DRY_RUN=0) settle or liquidate first, that counts as the keeper too.
 *
 *   bun scripts/e2e-testnet.ts [--club test:e2e-7]
 */
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, parseEventLogs, getAddress, BaseError, ContractFunctionRevertedError, type Address, type Hex, type LocalAccount, type PublicClient, type WalletClient } from "viem";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { networkFor } from "../src/config/networks.ts";
import { accountFor } from "../src/keys/keystore.ts";
import { clubOracleAbi, perpEngineAbi, liquidityPoolAbi } from "../src/chain/abi.ts";
import { ElysiumOracleClient, toPx1e8, clampPx1e8 } from "../src/oracle/elysium.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { ElysiumIndexer } from "../src/indexer/elysium.ts";
import { liquidationPass, settlePass } from "../src/keepers/liquidator.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { senderFor } from "../src/chain/sender.ts";
import { revertName as decodeRevert } from "../src/chain/revert.ts";
import { TEST_MARKETS, LEGACY_TEST_MARKET } from "../src/markets/test-markets.ts";
import { RemoteOracleSigner, type OracleSigner } from "../src/signer/signer.ts";

const usdcAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const extraAbi = parseAbi([
  "function sharesOf(address) view returns (uint256)",
  "function maintenanceBps() view returns (uint256)",
  "function windowClosed(uint256 id) view returns (bool)",
  "function withdrawReady(uint256 requestId) view returns (bool)",
]);

export const E2E = {
  depositUsdc: 10_000n * 10n ** 6n, // LP deposit
  collateralUsdc: 50n * 10n ** 6n, // per position (2x: ~100 USDC notional, 1% of the deposit)
  leverage1e2: 200n,
  maxCrashSteps: 6, // 0.85^4 ≈ 0.52: a 2x long at 15% maintenance is liquidatable below × 0.588
  keeperWaitMs: 60_000,
  windowWaitMs: 16 * 60_000, // a withdraw queued behind a live-result window (≤ 15 minutes)
  lockHours: 144, // the full 6 days: signer B signs no shorter new lock (N-114); released after the post
};

export interface E2EDeps {
  rpcUrl: string;
  chainId: number;
  oracle: Address;
  engine: Address;
  pool: Address;
  usdc: Address;
  /** the market to use; empty = a fresh e2e market (never priced, locked or held) */
  club: string;
  trader: () => Promise<LocalAccount | undefined>;
  signerA: () => Promise<LocalAccount | OracleSigner | undefined>;
  signerB: () => Promise<LocalAccount | OracleSigner | undefined>;
  liquidator: () => Promise<LocalAccount | undefined>;
  /** moves chain time forward by s seconds (local test chains); on 46630 the script waits instead */
  advance?: (s: number) => Promise<void>;
  log?: (s: string) => void;
  params?: Partial<typeof E2E>;
  /** tests only: runs after each price post of the liquidating step (stands in for the worker's own keeper) */
  afterCrashPost?: () => Promise<void>;
  /** tests only: runs after the crash steps, before the step's last reads */
  beforeLiquidationRead?: (posId: bigint) => Promise<void>;
}

export interface StepResult {
  step: string;
  pass: boolean;
  detail: string;
}

/** every contract error the e2e can meet, for naming reverts */
const E2E_ABI = [...clubOracleAbi, ...perpEngineAbi, ...liquidityPoolAbi].filter((x) => (x as { type: string }).type === "error");

/**
 * The first e2e market that no run has used: listed on the engine, never priced, never locked,
 * not on HOLD (N-109). test:e2e-1 .. test:e2e-50, then the single test:e2e of older deployments.
 */
export async function freshTestMarket(pub: PublicClient, engine: Address, oracle: Address): Promise<string | undefined> {
  // test:e2e-1, -2, ... while listed (scripts/list-test-markets.ts lists them in order, --count
  // can go past 50), then the single test:e2e of older deployments
  const names = Array.from({ length: 1000 }, (_, i) => `test:e2e-${i + 1}`);
  for (const c of [...names, LEGACY_TEST_MARKET]) {
    const k = onchainClubId(c);
    const [listed] = (await pub.readContract({ address: engine, abi: perpEngineAbi, functionName: "markets", args: [k] })) as readonly unknown[] as [boolean];
    if (!listed) {
      if (c === LEGACY_TEST_MARKET) break;
      // past the listed ones: jump to the legacy market
      return freshLegacy(pub, engine, oracle);
    }
    const [px, , held] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "priceOf", args: [k] })) as readonly [bigint, bigint, boolean];
    const [start, , nonce, lastEnd] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "lockOf", args: [k] })) as readonly bigint[] as [bigint, bigint, bigint, bigint];
    if (px === 0n && !held && start === 0n && nonce === 0n && lastEnd === 0n) return c;
  }
  return undefined;
}

async function freshLegacy(pub: PublicClient, engine: Address, oracle: Address): Promise<string | undefined> {
  const k = onchainClubId(LEGACY_TEST_MARKET);
  const [listed] = (await pub.readContract({ address: engine, abi: perpEngineAbi, functionName: "markets", args: [k] })) as readonly unknown[] as [boolean];
  if (!listed) return undefined;
  const [px, , held] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "priceOf", args: [k] })) as readonly [bigint, bigint, boolean];
  const [start, , nonce, lastEnd] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "lockOf", args: [k] })) as readonly bigint[] as [bigint, bigint, bigint, bigint];
  return px === 0n && !held && start === 0n && nonce === 0n && lastEnd === 0n ? LEGACY_TEST_MARKET : undefined;
}

/** the custom error a call reverts with, or "" if it does not revert */
async function revertName(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "";
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : undefined;
    return r instanceof ContractFunctionRevertedError ? (r.data?.errorName ?? r.reason ?? "reverted") : `error: ${(e as Error).message.split("\n")[0]}`;
  }
}

export async function runE2E(d: E2EDeps): Promise<StepResult[]> {
  const log = d.log ?? console.log;
  const P = { ...E2E, ...d.params };
  const results: StepResult[] = [];
  const record = (step: string, pass: boolean, detail: string) => {
    results.push({ step, pass, detail });
    log(`${pass ? "PASS" : "FAIL"}  ${step}: ${detail}`);
    return pass;
  };
  const refuse = (why: string) => (record("preflight", false, `${why}; nothing sent`), results);

  const net = networkFor(d.chainId);
  if (d.chainId !== 46630 || net.mainnet || !net.testOnly) return refuse(`chain ${d.chainId} is not the test-only chain 46630`);
  const pub = createPublicClient({ transport: http(d.rpcUrl), pollingInterval: 1_000 }) as PublicClient;
  const live = await pub.getChainId();
  if (live !== d.chainId) return refuse(`the RPC serves chain ${live}, not ${d.chainId}`);
  for (const [n, a] of Object.entries({ oracle: d.oracle, engine: d.engine, pool: d.pool, usdc: d.usdc }))
    if (!a || (await pub.getCode({ address: a })) === undefined) return refuse(`no contract at ${n} ${a ?? "(unset)"}`);

  const trader = await d.trader();
  const sA = await d.signerA();
  const sB = await d.signerB();
  const liq = await d.liquidator();
  if (!trader || !sA || !sB || !liq) return refuse("a keystore is missing (deployer, signer-a, signer-b, liquidator)");
  const w = createWalletClient({ account: trader, transport: http(d.rpcUrl) }) as WalletClient;
  // every send goes through the wallet's one sender, as in the worker (N-106): gas is the estimate
  // × 1.5 (a close one second later can take a dearer branch, N-108) and a nonce clash is retried
  const traderSender = senderFor(pub, trader, d.chainId, { rpcUrl: d.rpcUrl, log });
  const liqSender = senderFor(pub, liq, d.chainId, { rpcUrl: d.rpcUrl, log });
  const send = async (address: Address, abi: readonly unknown[], functionName: string, args: unknown[]) => {
    const hash = await traderSender.send({ to: address, abi: [...abi, ...E2E_ABI], data: encodeFunctionData({ abi, functionName, args } as never) });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
    return rc;
  };
  const blockTime = async () => Number((await pub.getBlock()).timestamp);
  // ClubOracle's post interval for this deployment (N-105): 30 s by default on test chains
  const INTERVAL_S = Number(await pub.readContract({ address: d.oracle, abi: clubOracleAbi, functionName: "MIN_POST_INTERVAL" }));
  // a fresh client each time: it reads the chain's state and uses the chain's clock
  const oracleClient = () => new ElysiumOracleClient({ chainId: d.chainId, oracle: d.oracle, signerA: sA, signerB: sB, wallet: w, publicClient: pub, dryRun: false, now: blockTime, minPostIntervalS: INTERVAL_S });
  // a fresh e2e market each run (N-109): never priced, locked or held, so nothing from a previous
  // run (its price, its lock, ClubOracle's gap between locks) is in the way
  const club = d.club || (await freshTestMarket(pub, d.engine, d.oracle));
  if (!club) return refuse(`no fresh e2e market left on this deployment (all of ${TEST_MARKETS.length} used): list more with "bun scripts/list-test-markets.ts --chain ${d.chainId}"`);
  const id = onchainClubId(club);
  const priceOf = async () => (await pub.readContract({ address: d.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [id] })) as readonly [bigint, bigint, boolean];
  const isLocked = async () => (await pub.readContract({ address: d.oracle, abi: clubOracleAbi, functionName: "locked", args: [id] })) as boolean;
  const equityOf = async (pos: bigint) => (await pub.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "equityOf", args: [pos] })) as bigint;
  /** waits out ClubOracle's post interval since the club's last post (N-092, N-105) */
  const waitInterval = async () => {
    const [, at] = await priceOf();
    const target = Number(at) + INTERVAL_S + 2;
    let now = await blockTime();
    if (now >= target) return;
    log(`  waiting ${target - now} s for the ${INTERVAL_S}-second interval since the last post`);
    if (d.advance) return d.advance(target - now);
    while ((now = await blockTime()) < target) await Bun.sleep(Math.min(15_000, (target - now) * 1000));
  };
  /** posts px (the client clamps to the 15% bound); returns the price actually posted */
  const postPx = async (px: number) => {
    await waitInterval();
    const r = await oracleClient().push([{ clubId: club, px }]);
    if (!r.ok.length) throw new Error(`price post for ${club} ${r.deferred?.length ? "deferred (interval)" : "failed"}`);
    return r.posted?.[club] ?? px;
  };
  const simulatePost = (px1e8: bigint, rid: bigint) =>
    revertName(() => pub.simulateContract({ address: d.oracle, abi: clubOracleAbi, functionName: "post", args: [id, px1e8, rid, "0x", "0x"], account: trader }));
  const lastRid = async () => (await pub.readContract({ address: d.oracle, abi: clubOracleAbi, functionName: "lastResultId", args: [id] })) as bigint;
  const step = async (name: string, fn: () => Promise<string>) => {
    try {
      return record(name, true, await fn());
    } catch (e) {
      // a revert by name (BadLock(), TooSoon(), ...), not "reverted for an unknown reason"
      const named = decodeRevert(e, E2E_ABI);
      const msg = (e as Error).message.split("\n")[0]!;
      return record(name, false, (named && !msg.includes(named) ? `reverts ${named}: ${msg}` : msg).slice(0, 300));
    }
  };
  const fromBlock = await pub.getBlockNumber();
  log(`chain ${d.chainId} (test-only), club ${club}, trader ${trader.address}, keeper ${liq.address}, signer B ${"where" in sB && sB.where === "remote" ? "service (remote)" : "local keystore"}`);

  // 0. test USDC for the trader (the test token's open mint)
  const need = P.depositUsdc + 3n * P.collateralUsdc;
  if (!(await step("test USDC", async () => {
    const bal = (await pub.readContract({ address: d.usdc, abi: usdcAbi, functionName: "balanceOf", args: [trader.address] })) as bigint;
    if (bal < need) await send(d.usdc, usdcAbi, "mint", [trader.address, need - bal]);
    await send(d.usdc, usdcAbi, "approve", [d.pool, P.depositUsdc]);
    await send(d.usdc, usdcAbi, "approve", [d.engine, 3n * P.collateralUsdc]);
    return `balance ${fmt(bal < need ? need : bal)} tUSDC, pool and engine approved`;
  }))) return results;

  // 1. LP deposit
  let shares = 0n;
  if (!(await step("LP deposit", async () => {
    const rc = await send(d.pool, liquidityPoolAbi, "deposit", [P.depositUsdc]);
    const ev = parseEventLogs({ abi: liquidityPoolAbi, logs: rc.logs, eventName: "Deposit" })[0];
    if (!ev) throw new Error("no Deposit event");
    shares = ev.args.shares;
    const nav = (await pub.readContract({ address: d.pool, abi: liquidityPoolAbi, functionName: "nav" })) as bigint;
    return `${fmt(P.depositUsdc)} tUSDC → ${shares} shares; pool NAV ${fmt(nav)} tUSDC`;
  }))) return results;

  // the club needs a price, not on HOLD and not locked
  let price = 0;
  if (!(await step("club price", async () => {
    const [px, , held] = await priceOf();
    if (held) throw new Error(`${club} is on HOLD; pick another club with --club`);
    if (await isLocked()) throw new Error(`${club} is under a match lock; pick another club with --club`);
    if (px === 0n) price = await postPx(100);
    else price = Number(px) / 1e8;
    return px === 0n ? `no price yet: posted 100 (signed by both signers)` : `Form Price ${price}`;
  }))) return results;

  // 2. two longs and a short at 2x
  const pos: Record<"queued" | "liquidated" | "short", bigint> = { queued: 0n, liquidated: 0n, short: 0n };
  for (const [k, side] of [["queued", "long"], ["liquidated", "long"], ["short", "short"]] as const)
    if (!(await step(`open ${side} 2x (${k === "short" ? "closed at once" : k === "queued" ? "closed during the lock" : "to be liquidated"})`, async () => {
      const rc = await send(d.engine, perpEngineAbi, "open", [id, side === "long", P.collateralUsdc, P.leverage1e2]);
      const ev = parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "Opened" })[0];
      if (!ev) throw new Error("no Opened event");
      pos[k] = ev.args.posId;
      return `position ${ev.args.posId}: margin ${fmt(ev.args.collateral)}, notional ${fmt(ev.args.notional)}, fee ${fmt(ev.args.fee)} tUSDC`;
    }))) return results;

  // 3. close the short (no lock: settles at once)
  await step("close short", async () => {
    const rc = await send(d.engine, perpEngineAbi, "close", [pos.short]);
    const ev = parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "Closed" })[0];
    if (!ev) throw new Error("no Closed event");
    return `position ${pos.short} closed: equity ${fmt(ev.args.equity)}, paid ${fmt(ev.args.paid)} tUSDC`;
  });

  // 4. ClubOracle's own limits (N-092): checked before signatures, so the simulation needs none
  await step("oracle limits: post interval", async () => {
    const [px, at] = await priceOf();
    const now = await blockTime();
    if (now >= Number(at) + INTERVAL_S) return `last post ${now - Number(at)} s ago: interval already over, checked again after the result post`;
    const e = await simulatePost(px, (await lastRid()) + 1n);
    if (e !== "TooSoon") throw new Error(`a post ${now - Number(at)} s after the last one gave "${e || "no revert"}", not TooSoon`);
    return `a post ${now - Number(at)} s after the last one is refused (TooSoon; interval ${INTERVAL_S} s)`;
  });

  // 5. match lock (N-091), signed by both signers
  let lockedOk = await step("match lock set", async () => {
    const t = await blockTime();
    const r = await oracleClient().setLock(club, t, t + P.lockHours * 3600);
    if (!(await isLocked())) throw new Error("ClubOracle does not report the club locked");
    return `locked from ${new Date(t * 1000).toISOString()} for up to ${P.lockHours} h (nonce ${r.nonce}, tx ${r.hash})`;
  });
  if (!lockedOk) return results;

  await step("open refused during the lock", async () => {
    const e = await revertName(() => pub.simulateContract({ address: d.engine, abi: perpEngineAbi, functionName: "open", args: [id, true, P.collateralUsdc, P.leverage1e2], account: trader }));
    if (e !== "Locked") throw new Error(`open during the lock gave "${e || "no revert"}", not Locked`);
    return "PerpEngine.open reverts Locked";
  });

  let frozenEquity = 0n;
  const queuedOk = await step("close queued during the lock", async () => {
    frozenEquity = await equityOf(pos.queued);
    const rc = await send(d.engine, perpEngineAbi, "close", [pos.queued]);
    if (parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "Closed" }).length) throw new Error("the close settled at the frozen price");
    if (!parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "CloseQueued" }).length) throw new Error("no CloseQueued event");
    return `position ${pos.queued} queued; at the frozen price it would have had equity ${fmt(frozenEquity)} tUSDC`;
  });

  // 6. the result: 15% down, then the lock is released (the worker releases once the price has converged)
  let resultPx = 0;
  await step("result price posted", async () => {
    resultPx = await postPx(price * 0.85);
    const [px, at] = await priceOf();
    const e = await simulatePost(clampPx1e8(px, toPx1e8(resultPx * 1.16)), (await lastRid()) + 1n);
    if (e !== "TooSoon") throw new Error(`a second post at once gave "${e || "no revert"}", not TooSoon`);
    return `posted ${resultPx} (was ${price}) at ${new Date(Number(at) * 1000).toISOString()}; a second post at once is refused (TooSoon)`;
  });
  await step("match lock released", async () => {
    const r = await oracleClient().setLock(club, 0, 0);
    if (await isLocked()) throw new Error("still locked");
    return `released (nonce ${r.nonce})`;
  });

  // 7. the queued close settles at the post-result price (the worker's settle keeper may take it first)
  if (queuedOk)
    await step("queued close settled at the post-result price", async () => {
      const idx = new ElysiumIndexer(new MemoryKV(), pub, d.engine, fromBlock);
      const until = Date.now() + P.keeperWaitMs;
      while (Date.now() < until) {
        const logs = await pub.getContractEvents({ address: d.engine, abi: perpEngineAbi, eventName: "Closed", args: { posId: pos.queued }, fromBlock });
        const ev = logs[0] as { args: { equity: bigint; paid: bigint } } | undefined;
        if (ev) {
          if (ev.args.paid >= frozenEquity) throw new Error(`paid ${fmt(ev.args.paid)} tUSDC, not below the frozen-price equity ${fmt(frozenEquity)}`);
          return `position ${pos.queued} paid ${fmt(ev.args.paid)} tUSDC at ${resultPx}, not the ${fmt(frozenEquity)} the frozen price ${price} would have paid`;
        }
        // settled from this script's own wallet (anyone may settle): the worker's liquidator uses the
        // liquidator wallet at the same time, from another process
        const r = await settlePass({ indexer: idx, publicClient: pub, sender: traderSender, engine: d.engine, oracle: d.oracle, dryRun: false });
        if (!r.settled.length) await Bun.sleep(2_000);
      }
      throw new Error(`position ${pos.queued} not settled within ${P.keeperWaitMs / 1000} s`);
    });

  // 8. 15% steps, one interval apart, until the other long is liquidatable. The worker's own keeper
  // (DRY_RUN=0 on the server) may liquidate it between a post and the next read: the position is then
  // gone (isLiquidatable false, equityOf 0), so a Liquidated event for it counts as liquidatable and taken
  // (2026-12-21: the server's keeper took position 2 first and the step reported "equity 0.00")
  const liquidatedEv = async () => {
    const logs = await pub.getContractEvents({ address: d.engine, abi: perpEngineAbi, eventName: "Liquidated", args: { posId: pos.liquidated }, fromBlock });
    return logs[0] as { args: { keeper: Address; remaining: bigint; bounty: bigint } } | undefined;
  };
  // the RPC can serve the new state a little before the log, so a deleted position waits for its event
  const liquidatedEvWithin = async (ms: number) => {
    const until = Date.now() + ms;
    for (;;) {
      const ev = await liquidatedEv();
      if (ev || Date.now() > until) return ev;
      await Bun.sleep(2_000);
    }
  };
  const gone = async (id: bigint) => ((await pub.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "positions", args: [id] })) as readonly [Address, ...unknown[]])[0] === "0x0000000000000000000000000000000000000000";
  const crashedOk = await step("liquidating price", async () => {
    let px = resultPx;
    let refused = false;
    for (let i = 0; i < P.maxCrashSteps; i++) {
      if (await pub.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "isLiquidatable", args: [pos.liquidated] })) break;
      if (await liquidatedEv()) break;
      if (i === 0) {
        await waitInterval();
        const [cur] = await priceOf();
        const e = await simulatePost((cur * 84n) / 100n, (await lastRid()) + 1n);
        if (e !== "MoveTooLarge") throw new Error(`a 16% step gave "${e || "no revert"}", not MoveTooLarge`);
        log("  a 16% step is refused (MoveTooLarge)");
        refused = true;
      }
      px = await postPx(px * 0.85);
      log(`  posted ${px}`);
      await d.afterCrashPost?.();
    }
    const how = refused ? `stepped ${resultPx} → ${px} in 15% steps ${INTERVAL_S} s apart; a 16% step refused (MoveTooLarge)` : `liquidatable at the result price ${resultPx} (no step needed)`;
    // with 15% maintenance one post never takes a position past zero (N-135): a liquidation that left
    // nothing (bad debt) is a failure, not a pass (review I-36)
    const tookIt = (ev: NonNullable<Awaited<ReturnType<typeof liquidatedEv>>>) => {
      if (ev.args.remaining === 0n) throw new Error(`position ${pos.liquidated} was liquidated with nothing left (bad debt), by ${getAddress(ev.args.keeper)}`);
      return `${how}; position ${pos.liquidated} became liquidatable and a keeper already took it (${getAddress(ev.args.keeper)}, remaining ${fmt(ev.args.remaining)} tUSDC)`;
    };
    const taken = await liquidatedEv();
    if (taken) return tookIt(taken);
    await d.beforeLiquidationRead?.(pos.liquidated);
    // a keeper can take it between any two reads (2026-12-21, twice on 46630): the position is then deleted,
    // so isLiquidatable is false and equityOf 0; only a Liquidated event for it makes that a pass
    const eq = await equityOf(pos.liquidated);
    if (await pub.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "isLiquidatable", args: [pos.liquidated] })) {
      if (eq <= 0n) throw new Error(`position ${pos.liquidated} is past zero equity (${fmt(eq)} tUSDC): bad debt after one post`);
      return `${how}; position ${pos.liquidated} equity ${fmt(eq)} tUSDC, liquidatable`;
    }
    if (await gone(pos.liquidated)) {
      const ev = await liquidatedEvWithin(60_000);
      if (ev) return tookIt(ev);
      throw new Error(`position ${pos.liquidated} is gone but no Liquidated event for it within 60 s`);
    }
    throw new Error(`position ${pos.liquidated} not liquidatable at ${px} (equity ${fmt(eq)})`);
  });

  // 9. the liquidator keeper takes it (the script's own keeper pass, or the worker's)
  if (crashedOk)
    await step("keeper liquidation", async () => {
      const idx = new ElysiumIndexer(new MemoryKV(), pub, d.engine, fromBlock);
      const until = Date.now() + P.keeperWaitMs;
      while (Date.now() < until) {
        const ev = await liquidatedEv();
        if (ev) {
          if (ev.args.remaining === 0n) throw new Error(`position ${pos.liquidated} was liquidated with nothing left (bad debt)`);
          return `position ${pos.liquidated} liquidated by ${getAddress(ev.args.keeper) === getAddress(liq.address) ? "clubora-liquidator" : ev.args.keeper}: remaining ${fmt(ev.args.remaining)}, bounty ${fmt(ev.args.bounty)} tUSDC`;
        }
        await idx.sync();
        const r = await liquidationPass({ indexer: idx, publicClient: pub, sender: liqSender, engine: d.engine, dryRun: false });
        if (!r.liquidated.length) await Bun.sleep(2_000);
      }
      throw new Error(`position ${pos.liquidated} not liquidated within ${P.keeperWaitMs / 1000} s`);
    });

  // 10. LP withdraw (queued behind a live-result window or a match lock on a club the pool is exposed to;
  // paid by this run or by the worker's keeper, whichever comes first)
  await step("LP withdraw", async () => {
    const before = (await pub.readContract({ address: d.usdc, abi: usdcAbi, functionName: "balanceOf", args: [trader.address] })) as bigint;
    const rc = await send(d.pool, liquidityPoolAbi, "requestWithdraw", [shares]);
    const q = parseEventLogs({ abi: liquidityPoolAbi, logs: rc.logs, eventName: "WithdrawQueued" })[0];
    if (q) {
      log(`  withdraw queued behind the windows and match locks open now (windows before #${q.args.windowCount}); waiting for them to end`);
      const until = Date.now() + P.windowWaitMs;
      const id = q.args.requestId;
      const done = async () => ((await pub.readContract({ address: d.pool, abi: liquidityPoolAbi, functionName: "requests", args: [id] })) as unknown as readonly unknown[])[3] === true;
      // paid only while no window and no match lock with exposure holds, checked at payment (N-136); the
      // worker's keeper may pay it first, and a new lock may make it wait again
      while (!(await done())) {
        if (Date.now() > until) throw new Error(`a window or match lock with exposure still holds after ${P.windowWaitMs / 60_000} minutes; run processWithdraw(${id}) later`);
        if (!(await pub.readContract({ address: d.pool, abi: extraAbi, functionName: "withdrawReady", args: [id] }))) {
          await Bun.sleep(10_000);
          continue;
        }
        try {
          await send(d.pool, liquidityPoolAbi, "processWithdraw", [id]);
        } catch (e) {
          if (!(await done())) log(`  processWithdraw(${id}) refused (${(e as Error).message.split("\n")[0]}); waiting again`);
        }
      }
    }
    const after = (await pub.readContract({ address: d.usdc, abi: usdcAbi, functionName: "balanceOf", args: [trader.address] })) as bigint;
    const left = (await pub.readContract({ address: d.pool, abi: extraAbi, functionName: "sharesOf", args: [trader.address] })) as bigint;
    if (after <= before) throw new Error("no tUSDC came back");
    return `${shares} shares → ${fmt(after - before)} tUSDC${q ? " (after the window or lock ended)" : ""}; shares left ${left}`;
  });

  const ok = results.every((r) => r.pass);
  log(ok ? `\nPASS (${results.length} steps)` : `\nFAIL (${results.filter((r) => !r.pass).map((r) => r.step).join(", ")})`);
  return results;
}

const fmt = (x: bigint) => (Number(x) / 1e6).toFixed(2);

/** signer B as its own service (N-093): ORACLE_SIGNER_B_URL and ORACLE_SIGNER_B_SECRET_FILE */
function remoteB(chainId: number, oracle: Address) {
  return async () => {
    const url = process.env.ORACLE_SIGNER_B_URL!;
    const secret = readFileSync((process.env.ORACLE_SIGNER_B_SECRET_FILE ?? "").replace(/^~/, homedir()), "utf8").trim();
    const info = await RemoteOracleSigner.info(url, secret);
    return new RemoteOracleSigner(info.address, url, secret, chainId, oracle);
  };
}

if (import.meta.main) {
  const i = process.argv.indexOf("--club");
  const club = i > 0 ? process.argv[i + 1]! : ""; // default: a fresh e2e market
  const chainId = Number(process.env.ELYSIUM_CHAIN_ID ?? 0);
  const env = (k: string) => (process.env[k] ?? "") as Address;
  const ks = (role: string, name: string) => () => accountFor(role, { [`${role}_KEYSTORE`]: name });
  const res = await runE2E({
    rpcUrl: process.env.ELYSIUM_RPC_URL || networkFor(46630).rpcUrl || "",
    chainId,
    oracle: env("ELYSIUM_ORACLE"),
    engine: env("ELYSIUM_ENGINE"),
    pool: env("ELYSIUM_POOL"),
    usdc: env("ELYSIUM_USDC"),
    club,
    trader: ks("TRADER", "clubora-deployer"),
    signerA: ks("ORACLE_SIGNER_A", "clubora-signer-a"),
    signerB: process.env.ORACLE_SIGNER_B_URL ? remoteB(chainId, env("ELYSIUM_ORACLE")) : ks("ORACLE_SIGNER_B", "clubora-signer-b"),
    liquidator: ks("LIQUIDATOR", "clubora-liquidator"),
  });
  process.exit(res.every((r) => r.pass) ? 0 : 1);
}

