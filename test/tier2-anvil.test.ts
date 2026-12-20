import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { devKey } from "./helpers/dev-keys.ts";
import { join } from "node:path";
import { existsSync, rmSync } from "node:fs";
import { ElysiumOracleClient } from "../src/oracle/elysium.ts";
import { buildOrder } from "../src/orders/build.ts";
import { clubOracleAbi, perpEngineAbi, liquidityPoolAbi } from "../src/chain/abi.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { ElysiumIndexer } from "../src/indexer/elysium.ts";
import { liquidationPass } from "../src/keepers/liquidator.ts";
import { Publisher } from "../src/oracle/publisher.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { TxSender } from "../src/chain/sender.ts";
import { encodeFunctionData, parseEventLogs } from "viem";
import { addGasLimits, withGasMargin, type UnsignedTx } from "../src/orders/gas.ts";
import { createApp } from "../src/api/app.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";

/**
 * Tier 2 end to end on a local anvil chain with the Elysium testnet chain id (99801): deploy with
 * the real script, push TypeScript-signed prices to the Solidity oracle, run the order builder's
 * transactions, index events and liquidate with the keeper. Local only: nothing leaves this Mac.
 */
const CONTRACTS = join(import.meta.dir, "../contracts");
const BROADCAST = mkdtempSync(join(tmpdir(), "clubora-tier2-"));
const PORT = 18_547;
const RPC = `http://127.0.0.1:${PORT}`;
// anvil's well-known development keys (public; local chain only)
const K = [0, 1, 2, 3, 4].map(devKey);
const deployer = privateKeyToAccount(K[0]!);
const signerA = privateKeyToAccount(K[1]!);
const signerB = privateKeyToAccount(K[2]!);
const trader = privateKeyToAccount(K[3]!);
const keeper = privateKeyToAccount(K[4]!);
const haveTools = Bun.which("anvil") && Bun.which("forge") && existsSync(join(CONTRACTS, "lib/openzeppelin-contracts"));

let anvil: ReturnType<typeof Bun.spawn> | undefined;
const addr: Record<string, Address> = {};
const chain = { id: 99801, name: "elysium-local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
const pub = createPublicClient({ chain, transport: http(RPC) });
const advance = async (secs: number) => {
  for (const [method, params] of [["evm_increaseTime", [secs]], ["evm_mine", []]] as const)
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
};
const blockTime = async () => Number((await pub.getBlock()).timestamp);
const wallet = (a: typeof deployer) => createWalletClient({ account: a, chain, transport: http(RPC) });
const usdcAbi2 = parseAbi(["function allowance(address,address) view returns (uint256)"]);
const usdcAbi = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);

describe.skipIf(!haveTools)("Tier 2 on a local Elysium-id chain", () => {
  beforeAll(async () => {
    anvil = Bun.spawn(["anvil", "--chain-id", "99801", "--port", String(PORT), "--silent"], { stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getBlockNumber();
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    const env = {
      ...process.env,
      ORACLE_SIGNER_A: signerA.address,
      ORACLE_SIGNER_B: signerB.address,
      TIMELOCK_PROPOSER: deployer.address,
      FEE_RECIPIENT: deployer.address,
      WINDOW_KEEPER: keeper.address,
      // its own broadcast folder: contracts/broadcast holds the real testnet deploy records
      FOUNDRY_BROADCAST: BROADCAST,
    };
    const p = Bun.spawnSync(["forge", "script", "script/DeployTier2.s.sol", "--tc", "DeployTier2", "--rpc-url", RPC, "--broadcast", "--private-key", K[0]!], { cwd: CONTRACTS, env });
    const out = p.stdout.toString();
    if (p.exitCode !== 0) throw new Error(out + p.stderr.toString());
    for (const [label, key] of [["USDC", "usdc"], ["ClubOracle", "oracle"], ["PerpEngine (proxy)", "engine"], ["LiquidityPool", "pool"], ["Timelock", "timelock"]] as const) {
      const m = new RegExp(`${label.replace(/[()]/g, "\\$&")} (0x[0-9a-fA-F]{40})`).exec(out);
      addr[key] = m![1] as Address;
    }
  }, 120_000);

  afterAll(() => {
    anvil?.kill();
    rmSync(BROADCAST, { recursive: true, force: true }); // never contracts/broadcast
  });

  const club = "fb:arsenal";

  test("oracle-pusher-ely: two TypeScript signatures accepted by ClubOracle; clamp converges", async () => {
    const client = new ElysiumOracleClient({ chainId: 99801, oracle: addr.oracle!, signerA, signerB, wallet: wallet(deployer), publicClient: pub as never, dryRun: false, now: blockTime });
    const truth = new Map([[club, 150]]);
    const pushed: number[] = [];
    let last = new Map<string, number>([[club, 100]]);
    // first a direct post at 100 so the clamp has a reference
    await client.push([{ clubId: club, px: 100 }]);
    const pubr = new Publisher({
      venue: "ely",
      client,
      store: { lastPublished: async () => last, record: async (rows) => void rows.forEach((r) => pushed.push(r.px)) },
      truth: async () => truth,
      clubs: async () => [club],
    });
    // one step per 10 minutes of chain time (ClubOracle's interval, N-092); a step inside it defers
    await pubr.step();
    expect(pushed).toEqual([]); // 100 was posted a moment ago: deferred, nothing recorded
    for (let i = 0; i < 5; i++) {
      await advance(601);
      await pubr.step();
    }
    // 100 → 115 → 132.25 → 150, then nothing (on change only)
    expect(pushed.map((x) => Math.round(x * 100) / 100)).toEqual([115, 132.25, 150]);
    const [px, , held] = (await pub.readContract({ address: addr.oracle!, abi: clubOracleAbi, functionName: "priceOf", args: [onchainClubId(club)] })) as [bigint, bigint, boolean];
    expect(px).toBe(150n * 10n ** 8n);
    expect(held).toBe(false);
    await client.setHold(club, true);
    const [, , held2] = (await pub.readContract({ address: addr.oracle!, abi: clubOracleAbi, functionName: "priceOf", args: [onchainClubId(club)] })) as [bigint, bigint, boolean];
    expect(held2).toBe(true);
    await client.setHold(club, false);
    void last;
  }, 60_000);

  test("POST /v1/orders Tier 2 transactions open a position; indexer and liquidator follow", async () => {
    const usdcW = wallet(deployer);
    // LP liquidity and trader funds (test token)
    await pub.waitForTransactionReceipt({ hash: await usdcW.writeContract({ address: addr.usdc!, abi: usdcAbi, functionName: "mint", args: [deployer.address, 1_000_000n * 10n ** 6n] }) });
    await pub.waitForTransactionReceipt({ hash: await usdcW.writeContract({ address: addr.usdc!, abi: usdcAbi, functionName: "approve", args: [addr.pool!, 2n ** 255n] }) });
    await pub.waitForTransactionReceipt({ hash: await usdcW.writeContract({ address: addr.pool!, abi: liquidityPoolAbi, functionName: "deposit", args: [1_000_000n * 10n ** 6n] }) });
    await pub.waitForTransactionReceipt({ hash: await usdcW.writeContract({ address: addr.usdc!, abi: usdcAbi, functionName: "mint", args: [trader.address, 1_000n * 10n ** 6n] }) });

    const order = buildOrder({ tier: 2, clubId: club, side: "long", user: trader.address, amount: String(1_000n * 10n ** 6n), leverage: 2 }, { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 99801, engine: addr.engine!, usdc: addr.usdc! } });
    expect(order.tier).toBe(2);
    const tw = wallet(trader);
    // N-108: both limits are ready before anything is sent; the open is estimated as if the approve had landed
    const txs = await addGasLimits(pub as never, trader.address, (order as { transactions: UnsignedTx[] }).transactions);
    expect(txs.map((t) => t.note)).toEqual(["approve USDC collateral", "open position"]);
    expect(await pub.readContract({ address: addr.usdc!, abi: usdcAbi2, functionName: "allowance", args: [trader.address, addr.engine!] })).toBe(0n);
    for (const tx of txs) {
      expect(BigInt(tx.gas!)).toBeGreaterThan(21_000n);
      const rc = await pub.waitForTransactionReceipt({ hash: await tw.sendTransaction({ to: tx.to, data: tx.data, gas: BigInt(tx.gas!) }) });
      expect(rc.status).toBe("success");
      expect(rc.gasUsed).toBeLessThan(BigInt(tx.gas!));
    }

    const kv = new MemoryKV();
    const start = await pub.getBlockNumber();
    const idx = new ElysiumIndexer(kv, pub as never, addr.engine!, 1n);
    await idx.sync();
    const open = await idx.openPositions();
    expect(open).toHaveLength(1);
    expect(open[0]!.owner).toBe(trader.address.toLowerCase());
    expect(await idx.volume30d(onchainClubId(club), new Date(Number((await pub.getBlock()).timestamp) * 1000))).toBeCloseTo(1_996.8, 6); // the chain's day (its clock runs ahead here) // (1,000 − 1.6 fee) × 2x
    void start;

    // price falls 48% in four 15% steps, 10 minutes apart (N-092) → liquidatable at 10% maintenance
    const client = new ElysiumOracleClient({ chainId: 99801, oracle: addr.oracle!, signerA, signerB, wallet: wallet(deployer), publicClient: pub as never, dryRun: false, now: blockTime });
    for (const px of [127.5, 108.375, 92.12, 78.3]) {
      await advance(601);
      const r = await client.push([{ clubId: club, px }]);
      expect(r.ok).toEqual([club]);
    }
    const res = await liquidationPass({ indexer: idx, publicClient: pub as never, wallet: wallet(keeper), engine: addr.engine!, dryRun: false });
    expect(res.liquidated).toEqual([open[0]!.posId]);
    await idx.sync();
    expect(await idx.openPositions()).toHaveLength(0);
    const keeperBal = (await pub.readContract({ address: addr.usdc!, abi: usdcAbi, functionName: "balanceOf", args: [keeper.address] })) as bigint;
    expect(keeperBal).toBeGreaterThan(0n); // 1% bounty
    const can = (await pub.readContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "isLiquidatable", args: [BigInt(open[0]!.posId)] })) as boolean;
    expect(can).toBe(false);
  }, 60_000);

  test("a close estimated in its open's second and sent one second later: bare estimate runs out of gas, the sender's margin lands (N-108)", async () => {
    // the 46630 e2e: a close estimated in its open's second costs more a second later. Here the funding update
    // alone tips it over; on 46630 the short was also 1 unit ahead (payProfit branch: the next test)
    const c2 = "fb:chelsea";
    const client = new ElysiumOracleClient({ chainId: 99801, oracle: addr.oracle!, signerA, signerB, wallet: wallet(deployer), publicClient: pub as never, dryRun: false, now: blockTime });
    await advance(601);
    expect((await client.push([{ clubId: c2, px: 100 }])).ok).toEqual([c2]);
    const tw = wallet(trader);
    const usdcW = wallet(deployer);
    await pub.waitForTransactionReceipt({ hash: await usdcW.writeContract({ address: addr.usdc!, abi: usdcAbi, functionName: "mint", args: [trader.address, 1_000n * 10n ** 6n] }) });
    await pub.waitForTransactionReceipt({ hash: await tw.writeContract({ address: addr.usdc!, abi: usdcAbi, functionName: "approve", args: [addr.engine!, 2n ** 255n] }) });
    const open = async (long: boolean) => {
      const rc = await pub.waitForTransactionReceipt({ hash: await tw.writeContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "open", args: [onchainClubId(c2), long, 50n * 10n ** 6n, 200n] }) });
      return parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "Opened" })[0]!.args.posId;
    };
    await open(true);
    await open(true);
    const short = await open(false);
    const data = encodeFunctionData({ abi: perpEngineAbi, functionName: "close", args: [short] });
    // estimated against the open's block (same second), as the e2e's wallet did
    const est = BigInt((await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_estimateGas", params: [{ from: trader.address, to: addr.engine, data }, "latest"] }) })).json() as { result: Hex }).result);
    const snap = (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_snapshot", params: [] }) })).json() as { result: string }).result;
    const t = await blockTime();
    const next = async () => void (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_setNextBlockTimestamp", params: [t + 1] }) }));
    await next();
    const bare = await pub.waitForTransactionReceipt({ hash: await tw.sendTransaction({ to: addr.engine!, data, gas: est }) });
    expect(bare.status).toBe("reverted");
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_revert", params: [snap] }) });
    await next();
    const sender = new TxSender(pub as never, trader, 99801, { rpcUrl: RPC });
    const ok = await pub.waitForTransactionReceipt({ hash: await sender.send({ to: addr.engine!, data /* its own estimate × 1.5 */ }) });
    expect(ok.status).toBe("success");
    const closed = parseEventLogs({ abi: perpEngineAbi, logs: ok.logs, eventName: "Closed" })[0]!.args;
    expect(closed.paid).toBeGreaterThan(0n);
  }, 60_000);

  test("POST /v1/orders close: its gas limit, estimated in the open's second, covers the payout branch once funding has put the short ahead (N-108)", async () => {
    const c2 = "fb:chelsea"; // priced in the test above
    const tw = wallet(trader);
    const open = async (long: boolean) => {
      const rc = await pub.waitForTransactionReceipt({ hash: await tw.writeContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "open", args: [onchainClubId(c2), long, 50n * 10n ** 6n, 200n] }) });
      return parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "Opened" })[0]!.args.posId;
    };
    await open(true);
    await open(true);
    const short = await open(false);
    // the endpoint, estimating against the open's block (as a wallet did on 46630)
    const atOpen = { ...pub, estimateGas: (a: Parameters<typeof pub.estimateGas>[0]) => pub.estimateGas({ ...a, blockTag: "latest" } as never) };
    const { app } = createApp({
      data: {} as never,
      kv: new MemoryKV(),
      scales: new ScaleSchedule(() => []),
      geoBlocked: [],
      orderEnv: { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 99801, engine: addr.engine!, usdc: addr.usdc! } },
      tier2Gas: (user, txs) => addGasLimits(atOpen as never, user, txs),
    });
    const res = await app.request("/v1/orders", { method: "POST", body: JSON.stringify({ tier: 2, action: "close", user: trader.address, posId: String(short) }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chainId: number; transactions: UnsignedTx[]; notAffiliated: string };
    expect(body.chainId).toBe(99801);
    expect(body.transactions).toHaveLength(1);
    const [tx] = body.transactions;
    expect(tx!.to.toLowerCase()).toBe(addr.engine!.toLowerCase());
    expect(tx!.data).toBe(encodeFunctionData({ abi: perpEngineAbi, functionName: "close", args: [short] }));
    // the limit is the open-second estimate (the cheap branch) × 1.5
    const cheap = await pub.estimateGas({ account: trader.address, to: addr.engine!, data: tx!.data, blockTag: "latest" } as never);
    expect(BigInt(tx!.gas!)).toBe(withGasMargin(cheap));
    // later, funding from the two longs puts the short ahead: close then also pays from the pool
    const collateral = (await pub.readContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "equityOf", args: [short] })) as bigint;
    for (let i = 0; i < 120 && ((await pub.readContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "equityOf", args: [short] })) as bigint) <= collateral; i++) await advance(30);
    expect((await pub.readContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "equityOf", args: [short] })) as bigint).toBeGreaterThan(collateral);
    const rpc = async (method: string, params: unknown[] = []) => ((await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result: string }).result;
    // the bare estimate does not cover it
    const snap = await rpc("evm_snapshot");
    const bare = await pub.waitForTransactionReceipt({ hash: await tw.sendTransaction({ to: tx!.to, data: tx!.data, gas: cheap }) });
    expect(bare.status).toBe("reverted");
    await rpc("evm_revert", [snap]);
    // the returned limit does
    const rc = await pub.waitForTransactionReceipt({ hash: await tw.sendTransaction({ to: tx!.to, data: tx!.data, gas: BigInt(tx!.gas!) }) });
    expect(rc.status).toBe("success");
    expect(parseEventLogs({ abi: liquidityPoolAbi, logs: rc.logs, eventName: "ProfitPaid" })).toHaveLength(1); // the payout branch
    expect(parseEventLogs({ abi: perpEngineAbi, logs: rc.logs, eventName: "Closed" })[0]!.args.paid).toBeGreaterThan(collateral);

    // a transaction that would revert is refused by name; no RPC means no Tier 2 order at all
    const again = await app.request("/v1/orders", { method: "POST", body: JSON.stringify({ tier: 2, action: "close", user: trader.address, posId: String(short) }) });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe("close position would revert: Unknown()");
    const broke = privateKeyToAccount(devKey(7));
    const poor = await app.request("/v1/orders", { method: "POST", body: JSON.stringify({ tier: 2, clubId: c2, side: "long", user: broke.address, amount: "5000000", leverage: 2 }) });
    expect(((await poor.json()) as { error: string }).error).toMatch(/^open position would revert: ERC20InsufficientBalance\(0x/i);
    const { app: noRpc } = createApp({ data: {} as never, kv: new MemoryKV(), scales: new ScaleSchedule(() => []), geoBlocked: [], orderEnv: { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 99801, engine: addr.engine!, usdc: addr.usdc! } } });
    const none = await noRpc.request("/v1/orders", { method: "POST", body: JSON.stringify({ tier: 2, action: "close", user: trader.address, posId: "1" }) });
    expect(none.status).toBe(400);
    expect(((await none.json()) as { error: string }).error).toMatch(/Tier 2 orders need gas limits/);
  }, 60_000);

  test("test chains list 50 e2e markets and a 60-second lock gap; more e2e markets through the 0-second timelock (N-109)", async () => {
    const { listTestMarkets } = await import("../scripts/list-test-markets.ts");
    const listed = async (c: string) => ((await pub.readContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "markets", args: [onchainClubId(c)] })) as readonly unknown[])[0];
    expect([await listed("test:e2e-1"), await listed("test:e2e-50"), await listed("test:e2e-51")]).toEqual([true, true, false]);
    expect(await pub.readContract({ address: addr.oracle!, abi: clubOracleAbi, functionName: "MIN_UNLOCKED_GAP" })).toBe(60n);
    const logs: string[] = [];
    const d = { rpcUrl: RPC, chainId: 99801, engine: addr.engine!, timelock: addr.timelock!, proposerAddr: deployer.address, proposer: async () => deployer, count: 52, log: (s: string) => void logs.push(s) };
    expect(await listTestMarkets(d)).toBe(true);
    expect([await listed("test:e2e-51"), await listed("test:e2e-52")]).toEqual([true, true]);
    expect(logs.at(-1)).toBe("listed test:e2e-51 .. test:e2e-52 (2)\nPASS");
    expect(await listTestMarkets({ ...d, log: (s: string) => void logs.push(`again ${s}`) })).toBe(true);
    expect(logs.some((l) => l.startsWith("again all 52 e2e markets already listed"))).toBe(true);
    expect(await listTestMarkets({ ...d, proposer: async () => trader, proposerAddr: trader.address, count: 53, log: () => {} })).toBe(false); // not the proposer
  }, 60_000);
});
