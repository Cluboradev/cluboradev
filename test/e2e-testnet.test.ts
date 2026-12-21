import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devKey } from "./helpers/dev-keys.ts";
import { runE2E } from "../scripts/e2e-testnet.ts";

/** scripts/e2e-testnet.ts against a local anvil chain with the test-only id 46630 and the real Tier 2 deploy. */
const CONTRACTS = join(import.meta.dir, "../contracts");
const PORT = 18_577;
const RPC = `http://127.0.0.1:${PORT}`;
const [deployer, signerA, signerB, liquidator] = [0, 1, 2, 3].map((i) => privateKeyToAccount(devKey(i)));
const have = Bun.which("anvil") && Bun.which("forge") && existsSync(join(CONTRACTS, "lib/openzeppelin-contracts"));
const pub = createPublicClient({ transport: http(RPC) });
const tmp = mkdtempSync(join(tmpdir(), "clubora-e2e-"));
let anvil: ReturnType<typeof Bun.spawn> | undefined;

describe.skipIf(!have)("e2e script on a local 46630 chain", () => {
  let addrs: { oracle: Address; engine: Address; pool: Address; usdc: Address };
  beforeAll(async () => {
    anvil = Bun.spawn(["anvil", "--chain-id", "46630", "--port", String(PORT), "--silent"], { stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getBlockNumber();
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    const env = { ORACLE_SIGNER_A: signerA!.address, ORACLE_SIGNER_B: signerB!.address, TIMELOCK_PROPOSER: deployer!.address, FEE_RECIPIENT: deployer!.address, WINDOW_KEEPER: deployer!.address, USDC_ADDRESS: "" };
    const p = Bun.spawnSync(["forge", "script", "script/DeployTier2.s.sol", "--tc", "DeployTier2", "--rpc-url", RPC, "--broadcast", "--private-key", devKey(0)], { cwd: CONTRACTS, env: { ...process.env, FOUNDRY_BROADCAST: join(tmp, "b"), ...env } });
    const out = p.stdout.toString();
    if (p.exitCode !== 0) throw new Error(out + p.stderr.toString());
    const pick = (label: string) => new RegExp(`${label.replace(/[()]/g, "\\$&")} (0x[0-9a-fA-F]{40})`).exec(out)![1] as Address;
    addrs = { oracle: pick("ClubOracle"), engine: pick("PerpEngine (proxy)"), pool: pick("LiquidityPool"), usdc: pick("USDC") };
  }, 120_000);
  afterAll(() => {
    anvil?.kill();
    rmSync(tmp, { recursive: true, force: true });
  });

  const advance = async (s: number) => {
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_increaseTime", params: [s] }) });
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "evm_mine", params: [] }) });
  };
  const deps = (logs: string[], over = {}) => ({
    rpcUrl: RPC, chainId: 46630, ...addrs, club: "", advance,
    trader: async () => deployer, signerA: async () => signerA, signerB: async () => signerB, liquidator: async () => liquidator,
    log: (s: string) => void logs.push(s), params: { keeperWaitMs: 10_000, windowWaitMs: 5_000 }, ...over,
  });

  test("trading, oracle limits, match lock with a queued close settled at the post-result price, liquidation, withdraw: all PASS", async () => {
    const logs: string[] = [];
    const res = await runE2E(deps(logs));
    expect(res.map((r) => `${r.pass ? "PASS" : "FAIL"} ${r.step}`)).toEqual([
      "PASS test USDC", "PASS LP deposit", "PASS club price",
      "PASS open long 2x (closed during the lock)", "PASS open long 2x (to be liquidated)", "PASS open short 2x (closed at once)", "PASS close short",
      "PASS oracle limits: post interval", "PASS match lock set", "PASS open refused during the lock", "PASS close queued during the lock",
      "PASS result price posted", "PASS match lock released", "PASS queued close settled at the post-result price",
      "PASS liquidating price", "PASS keeper liquidation", "PASS LP withdraw",
    ]);
    expect(logs.find((l) => l.includes("oracle limits"))).toContain("TooSoon");
    expect(logs.find((l) => l.includes("liquidating price"))).toContain("MoveTooLarge");
    expect(logs.find((l) => l.includes("keeper liquidation"))).toContain("liquidated by clubora-liquidator");
    expect(logs.at(-1)).toContain("PASS (17 steps)");
    expect(logs.find((l) => l.startsWith("chain "))).toContain("club test:e2e-1");
    // a second run right away (no waiting out the lock gap): a fresh market, all PASS (N-109)
    const logs2: string[] = [];
    const again = await runE2E(deps(logs2));
    expect(again.filter((r) => !r.pass)).toEqual([]);
    expect(logs2.find((l) => l.startsWith("chain "))).toContain("club test:e2e-2");
    // the first run's market again, by hand: with the test chains' 60-second lock gap (N-109)
    // it needs no wait either
    const used = await runE2E(deps([], { club: "test:e2e-1" }));
    expect(used.filter((r) => !r.pass)).toEqual([]);
  }, 240_000);

  test("the worker's keeper liquidating first (between a post and the next read) still passes both liquidation steps", async () => {
    // reproduces 2026-12-21 on 46630: the server worker's keeper took the position right after a price post; the
    // step then read a deleted position (isLiquidatable false, equity 0) and failed "not liquidatable ... equity 0.00"
    const { createWalletClient, parseAbi } = await import("viem");
    const { perpEngineAbi } = await import("../src/chain/abi.ts");
    const other = createWalletClient({ account: signerA!, transport: http(RPC) });
    let tookIt = 0;
    const workerKeeper = async () => {
      const n = (await pub.readContract({ address: addrs.engine, abi: parseAbi(["function nextPosId() view returns (uint256)"]), functionName: "nextPosId" })) as bigint;
      for (let id = 1n; id < n; id++) {
        if (!(await pub.readContract({ address: addrs.engine, abi: perpEngineAbi, functionName: "isLiquidatable", args: [id] }))) continue;
        await pub.waitForTransactionReceipt({ hash: await other.writeContract({ address: addrs.engine, abi: perpEngineAbi, functionName: "liquidate", args: [id], chain: null }) });
        tookIt++;
      }
    };
    const logs: string[] = [];
    const res = await runE2E(deps(logs, { afterCrashPost: workerKeeper }));
    expect(tookIt).toBeGreaterThan(0);
    expect(res.filter((r) => !r.pass)).toEqual([]);
    expect(logs.find((l) => l.includes("liquidating price"))).toContain("a keeper already took it");
    expect(logs.find((l) => l.includes("keeper liquidation"))).toContain(`liquidated by ${signerA!.address}`);
  }, 240_000);

  test("the worker's keeper liquidating after the step saw the position liquidatable, before its last reads, still passes", async () => {
    // reproduces the second 2026-12-21 failure on 46630 (release 240390955170-testnet): the loop saw position 2
    // liquidatable, the server's keeper (0x0945…fdBB) took it, then the step read equity 0 and failed
    const { createWalletClient } = await import("viem");
    const { perpEngineAbi } = await import("../src/chain/abi.ts");
    const other = createWalletClient({ account: signerB!, transport: http(RPC) });
    let tookIt = 0;
    const lateKeeper = async (id: bigint) => {
      if (!(await pub.readContract({ address: addrs.engine, abi: perpEngineAbi, functionName: "isLiquidatable", args: [id] }))) return;
      await pub.waitForTransactionReceipt({ hash: await other.writeContract({ address: addrs.engine, abi: perpEngineAbi, functionName: "liquidate", args: [id], chain: null }) });
      tookIt++;
    };
    const logs: string[] = [];
    const res = await runE2E(deps(logs, { beforeLiquidationRead: lateKeeper }));
    expect(tookIt).toBe(1);
    expect(res.filter((r) => !r.pass)).toEqual([]);
    expect(logs.find((l) => l.includes("liquidating price"))).toContain(`a keeper already took it (${signerB!.address}`);
    expect(logs.find((l) => l.includes("keeper liquidation"))).toContain(`liquidated by ${signerB!.address}`);
  }, 240_000);

  test("I-36: a liquidation that left nothing (bad debt) fails the step, never passes as taken", async () => {
    // two adverse posts with no keeper in between: the only way past zero equity at 15% maintenance
    const { createWalletClient, parseAbi } = await import("viem");
    const { perpEngineAbi, clubOracleAbi } = await import("../src/chain/abi.ts");
    const other = createWalletClient({ account: signerB!, transport: http(RPC) });
    const oracleAbi = parseAbi(["function postDigest(bytes32,uint256,uint64) view returns (bytes32)", "function post(bytes32,uint256,uint64,bytes,bytes)", "function MIN_POST_INTERVAL() view returns (uint256)"]);
    const lateCrash = async (id: bigint) => {
      const p = (await pub.readContract({ address: addrs.engine, abi: perpEngineAbi, functionName: "positions", args: [id] })) as unknown as readonly [Address, Hex];
      const [px] = (await pub.readContract({ address: addrs.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [p[1]] })) as unknown as readonly [bigint];
      const rid = (await pub.readContract({ address: addrs.oracle, abi: clubOracleAbi, functionName: "lastResultId", args: [p[1]] })) as bigint;
      await advance(Number(await pub.readContract({ address: addrs.oracle, abi: oracleAbi, functionName: "MIN_POST_INTERVAL" })) + 1);
      const next = (px * 85n) / 100n;
      const digest = (await pub.readContract({ address: addrs.oracle, abi: oracleAbi, functionName: "postDigest", args: [p[1], next, rid + 1n] })) as Hex;
      const [sa, sb] = [await signerA!.sign({ hash: digest }), await signerB!.sign({ hash: digest })];
      await pub.waitForTransactionReceipt({ hash: await other.writeContract({ address: addrs.oracle, abi: oracleAbi, functionName: "post", args: [p[1], next, rid + 1n, sa, sb], chain: null }) });
      await pub.waitForTransactionReceipt({ hash: await other.writeContract({ address: addrs.engine, abi: perpEngineAbi, functionName: "liquidate", args: [id], chain: null }) });
    };
    const logs: string[] = [];
    const res = await runE2E(deps(logs, { beforeLiquidationRead: lateCrash }));
    const step = res.find((r) => r.step === "liquidating price")!;
    expect(step.pass).toBe(false);
    expect(step.detail).toContain("nothing left (bad debt)");
  }, 240_000);

  test("oracle client: 30 live posts in one pass go out back to back and all land; the next pass reads nothing", async () => {
    const { ElysiumOracleClient } = await import("../src/oracle/elysium.ts");
    const { onchainClubId } = await import("../src/markets/catalog.ts");
    const { clubOracleAbi } = await import("../src/chain/abi.ts");
    const { createWalletClient } = await import("viem");
    const markets = (await Bun.file(join(CONTRACTS, "script/markets.json")).json()).clubs.slice(20, 50) as string[];
    let reads = 0;
    const counting = { ...pub, readContract: (a: never) => (reads++, pub.readContract(a)), getTransactionCount: pub.getTransactionCount, waitForTransactionReceipt: pub.waitForTransactionReceipt };
    const c = new ElysiumOracleClient({ chainId: 46630, oracle: addrs.oracle, signerA: signerA!, signerB: signerB!, wallet: createWalletClient({ account: deployer!, transport: http(RPC) }), publicClient: counting as never, dryRun: false });
    const t = Date.now();
    const r = await c.push(markets.map((m, i) => ({ clubId: m, px: 100 + i })));
    expect(r.failed).toEqual([]);
    expect(r.ok).toHaveLength(30);
    for (const [i, m] of markets.entries()) expect(((await pub.readContract({ address: addrs.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [onchainClubId(m)] })) as readonly [bigint, bigint, boolean])[0]).toBe(BigInt((100 + i) * 1e8));
    expect(reads).toBe(60); // lastResultId + priceOf per club
    const r2 = await c.push(markets.map((m, i) => ({ clubId: m, px: 101 + i })));
    expect(r2.deferred).toHaveLength(30); // ClubOracle's 10-minute interval (N-092)
    expect(reads).toBe(60);
    expect(Date.now() - t).toBeLessThan(30_000);
  }, 60_000);

  test("oracle client with the RPC URL: 60 live posts in ordered batches all land and are on chain", async () => {
    const { ElysiumOracleClient } = await import("../src/oracle/elysium.ts");
    const { onchainClubId } = await import("../src/markets/catalog.ts");
    const { clubOracleAbi } = await import("../src/chain/abi.ts");
    const { createWalletClient } = await import("viem");
    const markets = (await Bun.file(join(CONTRACTS, "script/markets.json")).json()).clubs.slice(100, 160) as string[];
    const c = new ElysiumOracleClient({ chainId: 46630, oracle: addrs.oracle, signerA: signerA!, signerB: signerB!, wallet: createWalletClient({ account: liquidator!, transport: http(RPC) }), publicClient: pub as never, rpcUrl: RPC, dryRun: false });
    const r = await c.push(markets.map((m, i) => ({ clubId: m, px: 200 + i })));
    expect(r.failed).toEqual([]);
    expect(r.ok).toHaveLength(60);
    for (const [i, m] of markets.entries()) expect(((await pub.readContract({ address: addrs.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [onchainClubId(m)] })) as readonly [bigint, bigint, boolean])[0]).toBe(BigInt((200 + i) * 1e8));
  }, 60_000);

  test("refuses another chain, a mismatched RPC and missing keystores before sending anything", async () => {
    const logs: string[] = [];
    expect((await runE2E(deps(logs, { chainId: 99901 })))[0]!.detail).toContain("not the test-only chain 46630");
    expect((await runE2E(deps(logs, { chainId: 99801 })))[0]!.detail).toContain("not the test-only chain 46630");
    expect((await runE2E(deps(logs, { liquidator: async () => undefined })))[0]!.detail).toContain("keystore is missing");
    expect((await runE2E(deps(logs, { engine: "0x000000000000000000000000000000000000dEaD" })))[0]!.detail).toContain("no contract at engine");
    expect(logs.every((l) => l.startsWith("FAIL  preflight"))).toBe(true);
  }, 60_000);
});
