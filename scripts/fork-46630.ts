#!/usr/bin/env bun
/**
 * The worker's sending and match locks on a local copy of the 46630 deployment (N-106, N-107).
 *
 * anvil forks the test chain at its latest block: the real ClubOracle, LiquidityPool and
 * PerpEngine with their real state (281 markets, posted prices, lock gaps). Only the keys are
 * swapped: ClubOracle and LiquidityPool get their own code rebuilt with anvil's public development
 * keys as signer A, signer B and window keeper (anvil_setCode; storage untouched), so this script
 * can sign. Nothing is sent to the real chain; no keystore or password is used.
 *
 * Then, with the worker's own code (ElysiumOracleClient, TxSender, runLockPass, windowPass,
 * settlePass):
 *  1. one wallet sends posts for every market, match locks and holds at once, while another
 *     process takes some of its nonces; the window keeper opens 40 windows at once: all land;
 *  2. a worker starting mid-match (NBA, cricket Test on day 3) and after full time locks at once,
 *     keeps the lock while the result is pending and releases only when applied and converged;
 *  3. the e2e's failed "close short" replayed at its own block (N-108).
 *
 *   bun scripts/fork-46630.ts            prints PASS / FAIL per check, ends "PASS (n checks)"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseAbiItem, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { devKey } from "../test/helpers/dev-keys.ts";
import { networkFor } from "../src/config/networks.ts";
import { clubOracleAbi, liquidityPoolAbi } from "../src/chain/abi.ts";
import { ElysiumOracleClient } from "../src/oracle/elysium.ts";
import { TxSender } from "../src/chain/sender.ts";
import { runLockPass, type LockFixture } from "../src/services/match-locks.ts";
import { queueWindows, windowPass } from "../src/keepers/window-keeper.ts";
import { settlePass } from "../src/keepers/liquidator.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { onchainClubId } from "../src/markets/catalog.ts";

const ROOT = join(import.meta.dir, "..");
const rec = JSON.parse(readFileSync(join(ROOT, "contracts/deployments/46630.json"), "utf8"));
const C = rec.contracts as Record<string, Address>;
const clubs: string[] = JSON.parse(readFileSync(join(ROOT, "contracts/script/markets.json"), "utf8")).clubs;
const upstream = networkFor(46630).rpcUrl;
if (!upstream) throw new Error("no RPC for 46630 in the network config");
const PORT = 18_646;
const RPC = `http://127.0.0.1:${PORT}`;

const dev = (i: number) => privateKeyToAccount(devKey(i));
const [sA, sB, pusher, keeper, liq] = [dev(1), dev(2), dev(3), dev(4), dev(5)];
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => (results.push([name, ok, detail]), console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`));

const rpc = async (method: string, params: unknown[] = []) => {
  const r = (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result?: unknown; error?: { message: string } };
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
const anvil = Bun.spawn(["anvil", "--fork-url", upstream, "--chain-id", "46630", "--port", String(PORT), "--silent", "--no-rate-limit"], { stdout: "ignore", stderr: "ignore" });
process.on("exit", () => anvil.kill());

try {
  for (let i = 0; i < 100; i++) {
    try {
      await rpc("eth_blockNumber");
      break;
    } catch {
      await Bun.sleep(200);
    }
  }
  const chain = { id: 46630, name: "fork", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const blockTime = async () => Number((await pub.getBlock()).timestamp);
  const warp = async (s: number) => (await rpc("evm_increaseTime", [s]), await rpc("evm_mine"));
  console.log(`local copy of 46630 at block ${await pub.getBlockNumber()} (${new Date((await blockTime()) * 1000).toISOString()})`);

  // rebuild ClubOracle and LiquidityPool with development keys, same constructor otherwise
  const interval = (await pub.readContract({ address: C.clubOracle!, abi: clubOracleAbi, functionName: "MIN_POST_INTERVAL" })) as bigint;
  const art = (n: string) => JSON.parse(readFileSync(join(ROOT, `contracts/out/${n}.sol/${n}.json`), "utf8")) as { abi: never; bytecode: { object: Hex } };
  const deployer = createWalletClient({ account: privateKeyToAccount(devKey(0)), chain, transport: http(RPC) });
  const swap = async (name: string, target: Address, args: unknown[]) => {
    const a = art(name);
    const hash = await deployer.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args: args as never });
    const at = (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
    await rpc("anvil_setCode", [target, await pub.getCode({ address: at })]);
  };
  const gap = (await pub.readContract({ address: C.clubOracle!, abi: clubOracleAbi, functionName: "MIN_UNLOCKED_GAP" })) as bigint;
  await swap("ClubOracle", C.clubOracle!, [sA.address, sB.address, interval, gap]);
  await swap("LiquidityPool", C.liquidityPool!, [C.usdc, C.perpEngine, C.clubOracle, keeper.address]);
  check("fork: real state kept, development keys in place", (await pub.readContract({ address: C.clubOracle!, abi: clubOracleAbi, functionName: "signerB" })) === sB.address, `post interval ${interval} s, ${clubs.length} markets`);

  // ── 1. one sender per wallet ────────────────────────────────────────────────────────────────
  const pusherSender = new TxSender(pub as never, pusher, 46630, { rpcUrl: RPC, log: (m) => console.log(`        ${m}`) });
  const wallet = createWalletClient({ account: pusher, chain, transport: http(RPC) });
  const client = new ElysiumOracleClient({ chainId: 46630, oracle: C.clubOracle!, signerA: sA, signerB: sB, wallet, publicClient: pub as never, rpcUrl: RPC, sender: pusherSender, dryRun: false, now: blockTime, minPostIntervalS: Number(interval) });
  const prices = await client.publishedPrices(clubs);
  await warp(Number(interval) + 5);
  const updates = clubs.map((c) => ({ clubId: c, px: (prices.get(c) ?? 50) * 1.03 }));
  // nonces taken behind the sender's back while it works (another process with the same key)
  let rogueSent = 0;
  const rogue = (async () => {
    for (let i = 0; i < 3; i++) {
      await Bun.sleep(150);
      await wallet.sendTransaction({ account: pusher, to: pusher.address, value: 0n }).then(() => rogueSent++, () => undefined);
    }
  })();
  const nonceBefore = await pub.getTransactionCount({ address: pusher.address });
  const lockClubs = clubs.slice(0, 12);
  const now0 = await blockTime();
  const [pushed, locked] = await Promise.all([
    client.push(updates),
    Promise.all(lockClubs.map((c, i) => client.setLock(c, now0 + 7200 + i, now0 + 7200 + i + 6 * 86400).then(() => true, (e) => (console.log(`        lock ${c}: ${(e as Error).message}`), false)))),
    client.setHold(clubs[20]!, true).then(() => client.setHold(clubs[20]!, false)),
    rogue,
  ]);
  if (process.env.FORK_DEBUG) {
    const blk = await pub.getBlockNumber();
    for (let b = blk - 60n; b <= blk; b++) {
      const bl = await pub.getBlock({ blockNumber: b, includeTransactions: true });
      for (const t of bl.transactions) {
        const rc = await pub.getTransactionReceipt({ hash: t.hash });
        if (rc.status !== "success") {
          const replay = await rpc("eth_call", [{ from: t.from, to: t.to, data: t.input, gas: `0x${t.gas.toString(16)}` }, `0x${(rc.blockNumber - 1n).toString(16)}`]).catch((e) => (e as Error).message);
          console.log("        reverted", t.hash.slice(0, 10), "from", t.from, "to", t.to, "nonce", t.nonce, "gas", t.gas, "used", rc.gasUsed, "replay", String(replay).slice(0, 200));
        }
      }
    }
  }
  if (process.env.FORK_DEBUG) for (const c of pushed.failed) console.log("        failed:", c, JSON.stringify(await pub.readContract({ address: C.clubOracle!, abi: clubOracleAbi, functionName: "priceOf", args: [onchainClubId(c)] }), (_, v) => (typeof v === "bigint" ? v.toString() : v)), "prev", prices.get(c), "lock", JSON.stringify([...(await client.lockStates([c])).values()], (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  check("pusher wallet: every market's post landed while locks and holds were sent at once", pushed.ok.length === clubs.length && pushed.failed.length === 0, `${pushed.ok.length}/${clubs.length} posts, ${pushed.failed.length} failed`);
  check("pusher wallet: every match lock landed in the same queue", locked.every(Boolean), `${locked.filter(Boolean).length}/${lockClubs.length} locks`);
  const nonceNow = await pub.getTransactionCount({ address: pusher.address });
  check("pusher wallet: no nonce skipped or reused (chain nonce moved by exactly sent + other process)", rogueSent > 0 && nonceNow - nonceBefore === pusherSender.sent + rogueSent, `${pusherSender.sent} by the sender + ${rogueSent} by the other process = ${nonceNow - nonceBefore}`);

  const kv = new MemoryKV();
  const keeperSender = new TxSender(pub as never, keeper, 46630, { rpcUrl: RPC });
  const fromBlock = await pub.getBlockNumber();
  const tNow = await blockTime();
  const winClubs = clubs.slice(30, 70);
  await Promise.all(winClubs.map((c, i) => queueWindows(kv, `fixture-${i}`, [c], tNow + 900)));
  const wp = { kv, sender: keeperSender, estimate: async (t: { to: Address; data: Hex }) => ((await pub.estimateGas({ account: keeper.address, to: t.to, data: t.data })) * 3n) / 2n, publicClient: pub as never, pool: C.liquidityPool!, dryRun: false };
  let opened = 0;
  for (let i = 0; i < 3 && Object.keys(await kv.hgetall("clubora:windows:pending")).length; i++) opened += (await windowPass({ ...wp, nowS: await blockTime() })).opened.length;
  const opens = (await pub.getLogs({ address: C.liquidityPool!, event: parseAbiItem("event WindowOpened(uint256 indexed id, bytes32 indexed clubId, uint64 endsAt)"), fromBlock })).length;
  check("window keeper: 40 full-time windows at once, every openWindow landed", opened === winClubs.length && opens === winClubs.length, `${opened}/${winClubs.length} opened, ${opens} WindowOpened events`);
  const liqSender = new TxSender(pub as never, liq, 46630, { rpcUrl: RPC });
  const st = await settlePass({ indexer: { openPositions: async () => [] }, publicClient: pub as never, sender: liqSender, engine: C.perpEngine!, oracle: C.clubOracle!, dryRun: false });
  check("liquidator: settle pass runs through its own sender", st.failed.length === 0, `${st.settled.length} settled, ${st.waiting.length} waiting`);

  // ── 2. match locks when the worker starts mid-match or after full time ──────────────────────
  // clubs not locked now, outside the deployed gap (60 s on 46630 since N-109). The live worker sets
  // locks up to 6 days ahead (N-111), so most clubs hold a pending lock: on the fork (development
  // keys) a pending lock of a chosen club is released first; that sets no gap.
  const free = ["nba:", "cri:", "fb:"].flatMap((p) => clubs.filter((c) => c.startsWith(p)).reverse());
  const states = await client.lockStates(free);
  const t0 = await blockTime();
  const usable = free.filter((c) => {
    const l = states.get(c)!;
    return (l.start === 0 || l.start > t0 + 600) && (!l.lastEnd || l.lastEnd + Number(gap) + 60 < t0);
  });
  const [nbaA, nbaB, cri, fbLate] = [usable.find((c) => c.startsWith("nba:")), usable.filter((c) => c.startsWith("nba:"))[1], usable.find((c) => c.startsWith("cri:")), usable.find((c) => c.startsWith("fb:"))];
  if (!nbaA || !nbaB || !cri || !fbLate) throw new Error(`not enough unlocked clubs on the fork: ${usable.join(", ")}`);
  for (const c of [nbaA, nbaB, cri, fbLate]) if (states.get(c)!.start !== 0) await client.setLock(c, 0, 0, states.get(c)!.nonce);
  const H = 3600;
  const fixtures: LockFixture[] = [
    { id: `nba:reg:fork:${nbaA}:${nbaB}`, sport: "nba", comp: "reg", home: nbaA, away: nbaB, startS: t0 - 2 * H, applied: false, status: "live" },
    { id: `cri:intl-test:fork:${cri}`, sport: "cri", comp: "intl-test", home: cri, away: "cri:other", startS: t0 - 50 * H, applied: false, status: "live" },
    { id: `fb:EPL:fork:${fbLate}`, sport: "fb", comp: "EPL", home: fbLate, away: "fb:other", startS: t0 - 9 * H, applied: false, status: "final" },
  ];
  const sides = [nbaA, nbaB, cri, fbLate];
  const isLocked = async (c: string) => (await pub.readContract({ address: C.clubOracle!, abi: clubOracleAbi, functionName: "locked", args: [onchainClubId(c)] })) as boolean;
  const pass = async (conv: (c: string) => boolean | undefined) => runLockPass({ client, clubs: sides, fixtures, nowS: await blockTime(), converged: conv, gapS: Number(gap), log: (m) => console.log(`        ${m}`) });
  // start-up: convergence unknown (the publisher has not run yet)
  await pass(() => undefined);
  const lockedAtStart = await Promise.all(sides.map(isLocked));
  check("start mid-match (NBA, both clubs) and on day 3 of a cricket Test: locked at once", lockedAtStart[0]! && lockedAtStart[1]! && lockedAtStart[2]!);
  check("start after full time with the result not applied: locked at once", lockedAtStart[3]!);
  await warp(60);
  await pass(() => true);
  check("next minute: no lock released while results are pending (the reported gap)", (await Promise.all(sides.map(isLocked))).every(Boolean));
  await warp(2 * H - 20 * 60);
  await pass(() => true);
  const nbaLock = (await client.lockStates([nbaA])).get(nbaA)!;
  check("NBA lock near its end with the result pending: extended", nbaLock.end > (await blockTime()) + H, `ends ${new Date(nbaLock.end * 1000).toISOString()}`);
  for (const f of fixtures.slice(0, 1).concat(fixtures.slice(2))) (f.applied = true), (f.appliedS = await blockTime());
  await pass((c) => (c === nbaA ? false : undefined));
  check("result applied, price not converged (or not known yet): still locked", (await isLocked(nbaA)) && (await isLocked(nbaB)) && (await isLocked(fbLate)));
  await pass(() => true);
  check("result applied and price converged: released", !(await isLocked(nbaA)) && !(await isLocked(nbaB)) && !(await isLocked(fbLate)));
  check("cricket Test still under way: stays locked", await isLocked(cri));
  console.log(`  (pusher sender sent ${pusherSender.sent} transactions in all)`);
  // ── 3. the e2e's "close short" (tx 0x65b15edb…, block 163725747), replayed at its own block ─────
  await replayClose();
} catch (e) {
  check("run", false, (e as Error).message.split("\n")[0]);
} finally {
  anvil.kill();
}
/**
 * N-108: position 3 was closed with a gas limit estimated at block 163725740 (its equity was then
 * exactly its collateral). One second later its equity was 1 unit above, so close took the
 * payProfit branch and ran out of gas. Replayed on a fork of block 163725746: the bare estimate
 * fails exactly so, the sender's margin (estimate × 1.5) closes it.
 */
async function replayClose() {
  // the engine of the deployment that tx belongs to (before the 2026-12-11 redeploy, N-109)
  const ENGINE_AT_163725740 = "0x6c08d6f854d4f08421a5b7ef1458b90b7a0a9ee1";
  const port = PORT + 1;
  const url = `http://127.0.0.1:${port}`;
  const a = Bun.spawn(["anvil", "--fork-url", upstream!, "--fork-block-number", "163725740", "--chain-id", "46630", "--port", String(port), "--silent", "--no-rate-limit"], { stdout: "ignore", stderr: "ignore" });
  const call = async (method: string, params: unknown[] = []) => {
    const r = (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result?: unknown; error?: { message: string } };
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result as string;
  };
  try {
    for (let i = 0; i < 100; i++) {
      try {
        await call("eth_blockNumber");
        break;
      } catch {
        await Bun.sleep(200);
      }
    }
    const owner = "0x5C5586D722885078c2894d4E100A609301E6FEc8";
    const data = "0x0aebeb4e0000000000000000000000000000000000000000000000000000000000000003"; // close(3)
    const est = BigInt(await call("eth_estimateGas", [{ from: owner, to: ENGINE_AT_163725740, data }, "latest"]));
    await call("anvil_impersonateAccount", [owner]);
    const snap = await call("evm_snapshot");
    const at = async (gas: bigint) => {
      await call("evm_setNextBlockTimestamp", [1796980072]);
      const h = await call("eth_sendTransaction", [{ from: owner, to: ENGINE_AT_163725740, data, gas: `0x${gas.toString(16)}` }]);
      for (let i = 0; i < 100; i++) {
        const rc = (await call("eth_getTransactionReceipt", [h])) as unknown as { status: string } | null;
        if (rc) return rc.status;
        await Bun.sleep(100);
      }
      return "no receipt";
    };
    const bare = await at(169_921n); // the failed transaction's own limit (the chain's estimate)
    await call("evm_revert", [snap]);
    const margin = await at((est * 3n) / 2n);
    check("e2e close short replayed at its block: bare estimate runs out of gas, estimate × 1.5 closes it", bare === "0x0" && margin === "0x1", `limit 169921 as sent: ${bare === "0x0" ? "out of gas" : "ok"}; anvil estimate ${est} × 1.5 = ${(est * 3n) / 2n} sent: ${margin === "0x1" ? "closed" : "reverted"}`);
  } catch (e) {
    // the public node keeps recent state only; the same failure is reproduced in test/tier2-anvil.test.ts (N-108, N-110)
    if (!/historical state .* not available|missing trie node/i.test((e as Error).message)) throw e;
    console.log("  SKIP  e2e close short replay: block 163725740's state is no longer served by the public RPC (covered by test/tier2-anvil.test.ts)");
  } finally {
    a.kill();
  }
}

const bad = results.filter((r) => !r[1]).length;
console.log(bad ? `\nFAIL (${bad} of ${results.length} checks)` : `\nPASS (${results.length} checks)`);
process.exit(bad ? 1 : 0);
