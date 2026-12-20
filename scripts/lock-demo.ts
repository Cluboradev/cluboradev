/**
 * The match lock and queued close, shown in the web app on test chain 46630 (SPEC_NOTES N-117).
 * The oracle side of the web app's browser run, done the way scripts/e2e-testnet.ts does it, on a
 * fresh e2e test market (never priced, locked or held):
 *   1. posts a Form Price of 100 (signed by both signers)
 *   2. waits for the clubora-tester wallet to open a position on the market in the web app
 *   3. sets a match lock with its kickoff 3 minutes ahead (the full 6 days, as signer B requires)
 *   4. waits for the tester's close in the web app to queue behind the lock (CloseQueued)
 *   5. posts the result (15% down), releases the lock and settles the queued close
 * With --withdraw it also shows the pool withdrawal rule (L-13): with the lock it opens the club's
 * live-result window (clubora-window-keeper), waits for the tester's pool withdrawal to queue behind
 * it (WithdrawQueued) and, after the release, pays it with the worker's withdrawal keeper pass.
 * Wallets (keystore passwords at hidden prompts): clubora-deployer sends the oracle transactions
 * and the settle, clubora-signer-a signs, signer B is the signer B service (ORACLE_SIGNER_B_URL).
 *   bun --env-file=.env --env-file=.env.46630 scripts/lock-demo.ts --out <evidence dir> [--club test:e2e-4] [--withdraw]
 * The record goes to <out>/lock-demo-<market>.json.
 * Test chain only: refuses any chain but 46630.
 */
import { createPublicClient, createWalletClient, encodeFunctionData, http, type Address, type PublicClient, type WalletClient } from "viem";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { networkFor } from "../src/config/networks.ts";
import { accountFor } from "../src/keys/keystore.ts";
import { clubOracleAbi, liquidityPoolAbi, perpEngineAbi } from "../src/chain/abi.ts";
import { withdrawPass } from "../src/keepers/withdrawals.ts";
import { ElysiumOracleClient } from "../src/oracle/elysium.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { ElysiumIndexer } from "../src/indexer/elysium.ts";
import { settlePass } from "../src/keepers/liquidator.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { senderFor } from "../src/chain/sender.ts";
import { RemoteOracleSigner } from "../src/signer/signer.ts";
import { freshTestMarket } from "./e2e-testnet.ts";

export const DEMO = { chainId: 46630, kickoffLeadS: 180, lockS: 6 * 86_400, waitMs: 3 * 3600_000, startPx: 100, windowS: 840, holdS: 60 };

const arg = (k: string, d = "") => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1]! : d);

if (import.meta.main) {
  const chainId = Number(process.env.ELYSIUM_CHAIN_ID ?? 0);
  const net = networkFor(chainId);
  if (chainId !== DEMO.chainId || net.mainnet || !net.testOnly) throw new Error(`chain ${chainId}: lock-demo runs on test chain ${DEMO.chainId} only`);
  const rpcUrl = process.env.ELYSIUM_RPC_URL || net.rpcUrl || "";
  const oracle = process.env.ELYSIUM_ORACLE as Address, engine = process.env.ELYSIUM_ENGINE as Address, pool = process.env.ELYSIUM_POOL as Address;
  const withWithdraw = process.argv.includes("--withdraw");
  const out = arg("--out", join(homedir(), ".clubora", "evidence", `lock-demo-${new Date().toISOString().slice(0, 10)}`));
  mkdirSync(out, { recursive: true });
  const pub = createPublicClient({ transport: http(rpcUrl), pollingInterval: 1_000 }) as PublicClient;
  if ((await pub.getChainId()) !== DEMO.chainId) throw new Error("the RPC is not chain 46630");
  const tester = readFileSync(".wallets/clubora-tester.addr", "utf8").trim().toLowerCase();

  const club = arg("--club") || (await freshTestMarket(pub, engine, oracle));
  if (!club) throw new Error("no fresh e2e market left: list more with scripts/list-test-markets.ts");
  const id = onchainClubId(club);
  console.log(`market ${club} for tester ${tester}`);

  const deployer = await accountFor("TRADER", { TRADER_KEYSTORE: "clubora-deployer" });
  const sA = await accountFor("ORACLE_SIGNER_A", { ORACLE_SIGNER_A_KEYSTORE: "clubora-signer-a" });
  const keeper = withWithdraw ? await accountFor("WINDOW_KEEPER", { WINDOW_KEEPER_KEYSTORE: "clubora-window-keeper" }) : undefined;
  if (!deployer || !sA || (withWithdraw && !keeper)) throw new Error("a keystore did not open");
  const secret = readFileSync((process.env.ORACLE_SIGNER_B_SECRET_FILE ?? "").replace(/^~/, homedir()), "utf8").trim();
  const info = await RemoteOracleSigner.info(process.env.ORACLE_SIGNER_B_URL!, secret);
  const sB = new RemoteOracleSigner(info.address, process.env.ORACLE_SIGNER_B_URL!, secret, chainId, oracle);
  const w = createWalletClient({ account: deployer, transport: http(rpcUrl) }) as WalletClient;
  const sender = senderFor(pub, deployer, chainId, { rpcUrl });
  const blockTime = async () => Number((await pub.getBlock()).timestamp);
  const interval = Number(await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "MIN_POST_INTERVAL" }));
  const client = () => new ElysiumOracleClient({ chainId, oracle, signerA: sA, signerB: sB, wallet: w, publicClient: pub, dryRun: false, now: blockTime, minPostIntervalS: interval });
  const fromBlock = await pub.getBlockNumber();
  const steps: { at: string; step: string; detail: string }[] = [];
  const log = (step: string, detail: string) => {
    steps.push({ at: new Date().toISOString(), step, detail });
    console.log(`${step}: ${detail}`);
    writeFileSync(join(out, `lock-demo-${club.split(":").pop()}.json`), JSON.stringify({ chainId, club, tester, steps }, null, 2));
  };
  const post = async (px: number) => {
    const [, at] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "priceOf", args: [id] })) as readonly [bigint, bigint, boolean];
    while ((await blockTime()) < Number(at) + interval + 2) await Bun.sleep(3_000);
    const r = await client().push([{ clubId: club, px }]);
    if (!r.ok.length) throw new Error(`price post for ${club} failed`);
    return r.posted?.[club] ?? px;
  };
  const waitEvent = async (eventName: "Opened" | "CloseQueued", what: string) => {
    const until = Date.now() + DEMO.waitMs;
    console.log(`waiting for ${what} (up to ${DEMO.waitMs / 3600_000} h)...`);
    while (Date.now() < until) {
      const logs = (await pub.getContractEvents({ address: engine, abi: perpEngineAbi, eventName, args: { clubId: id } as never, fromBlock })) as unknown as { args: { posId: bigint; owner: string }; transactionHash: string }[];
      const mine = logs.find((l) => l.args.owner.toLowerCase() === tester);
      if (mine) return mine;
      await Bun.sleep(4_000);
    }
    throw new Error(`no ${what} within ${DEMO.waitMs / 3600_000} h`);
  };

  log("price posted", `Form Price ${await post(DEMO.startPx)} (signed by both signers)`);
  const opened = await waitEvent("Opened", `the tester to open a position on ${club} in the web app`);
  log("tester opened", `position ${opened.args.posId} (tx ${opened.transactionHash})`);
  const kickoff = (await blockTime()) + DEMO.kickoffLeadS;
  const lock = await client().setLock(club, kickoff, kickoff + DEMO.lockS);
  log("match lock set", `kickoff ${new Date(kickoff * 1000).toISOString()}, locked until the result (nonce ${lock.nonce}, tx ${lock.hash})`);
  if (keeper) {
    // the live-result window full time would open (B§7): the lock holds it until the result
    const ks = senderFor(pub, keeper, chainId, { rpcUrl });
    const hash = await ks.send({ to: pool, data: encodeFunctionData({ abi: liquidityPoolAbi, functionName: "openWindow", args: [id, BigInt((await blockTime()) + DEMO.windowS)] }) });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`openWindow reverted (${hash})`);
    log("result window opened", `the pool's live-result window for ${club}, held by the lock (tx ${hash})`);
  }
  const queued = await waitEvent("CloseQueued", `the tester's close to queue behind the lock`);
  log("close queued", `position ${queued.args.posId} queued during the lock (tx ${queued.transactionHash})`);
  let wq: { args: { requestId: bigint; shares: bigint }; transactionHash: string } | undefined;
  if (keeper) {
    console.log("waiting for the tester's pool withdrawal to queue behind the window...");
    for (const until = Date.now() + DEMO.waitMs; !wq; await Bun.sleep(4_000)) {
      if (Date.now() > until) throw new Error("no queued pool withdrawal from the tester");
      const logs = (await pub.getContractEvents({ address: pool, abi: liquidityPoolAbi, eventName: "WithdrawQueued", args: { lp: tester as Address }, fromBlock })) as unknown as NonNullable<typeof wq>[];
      wq = logs[0];
    }
    log("withdrawal queued", `request ${wq.args.requestId} (${wq.args.shares} shares) queued behind the window (tx ${wq.transactionHash})`);
  }
  // the queued state stays on screen a while, so the browser run can capture it
  console.log(`holding the lock ${DEMO.holdS} s for the browser's screenshots...`);
  await Bun.sleep(DEMO.holdS * 1000);
  const result = await post(DEMO.startPx * 0.85);
  log("result posted", `Form Price ${result} (15% down)`);
  const rel = await client().setLock(club, 0, 0);
  log("match lock released", `nonce ${rel.nonce}, tx ${rel.hash}`);
  const idx = new ElysiumIndexer(new MemoryKV(), pub, engine, fromBlock);
  const until = Date.now() + 120_000;
  for (;;) {
    const closed = (await pub.getContractEvents({ address: engine, abi: perpEngineAbi, eventName: "Closed", args: { posId: queued.args.posId }, fromBlock })) as unknown as { args: { paid: bigint }; transactionHash: string }[];
    if (closed[0]) {
      log("queued close settled", `position ${queued.args.posId} paid ${(Number(closed[0].args.paid) / 1e6).toFixed(2)} tUSDC at the post-result price ${result} (tx ${closed[0].transactionHash})`);
      break;
    }
    if (Date.now() > until) throw new Error("the queued close did not settle within 2 minutes");
    // anyone may settle: the worker's keeper may take it first
    const r = await settlePass({ indexer: idx, publicClient: pub, sender, engine, oracle, dryRun: false });
    if (!r.settled.length) await Bun.sleep(3_000);
  }
  if (wq) {
    // the worker's withdrawal keeper pass (src/keepers/withdrawals.ts), as the worker runs it every 10 s
    const kv = new MemoryKV();
    const until2 = Date.now() + 300_000;
    for (;;) {
      const paid = (await pub.getContractEvents({ address: pool, abi: liquidityPoolAbi, eventName: "Withdraw", args: { lp: tester as Address }, fromBlock })) as unknown as { args: { shares: bigint; usdc: bigint }; transactionHash: string }[];
      const mine = paid.find((p) => p.args.shares === wq.args.shares);
      if (mine) {
        log("queued withdrawal paid", `request ${wq.args.requestId} paid ${(Number(mine.args.usdc) / 1e6).toFixed(2)} tUSDC to the tester by the withdrawal keeper after the window closed (tx ${mine.transactionHash})`);
        break;
      }
      if (Date.now() > until2) throw new Error(`request ${wq.args.requestId} not paid within 5 minutes`);
      const r = await withdrawPass({ kv, publicClient: pub, sender, pool, dryRun: false, log: (m) => console.error(m) });
      if (!r.paid.length) await Bun.sleep(5_000);
    }
  }
  console.log(`DONE: lock and queued close${wq ? " and the queued withdrawal" : ""} shown on ${club}. Evidence: ${join(out, `lock-demo-${club.split(":").pop()}.json`)}`);
}
