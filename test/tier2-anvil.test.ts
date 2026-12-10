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

/**
 * Tier 2 end to end on a local anvil chain with the Elysium testnet chain id (99801): deploy with
 * the real script, push TypeScript-signed prices to the Solidity oracle, run the order builder's
 * transactions, index events and liquidate with the keeper. Local only: nothing leaves this Mac.
 */
const CONTRACTS = join(import.meta.dir, "../contracts");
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
const wallet = (a: typeof deployer) => createWalletClient({ account: a, chain, transport: http(RPC) });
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
    };
    const p = Bun.spawnSync(["forge", "script", "script/DeployTier2.s.sol", "--tc", "DeployTier2", "--rpc-url", RPC, "--broadcast", "--private-key", K[0]!], { cwd: CONTRACTS, env });
    const out = p.stdout.toString();
    if (p.exitCode !== 0) throw new Error(out + p.stderr.toString());
    for (const [label, key] of [["USDC", "usdc"], ["ClubOracle", "oracle"], ["PerpEngine (proxy)", "engine"], ["LiquidityPool", "pool"]] as const) {
      const m = new RegExp(`${label.replace(/[()]/g, "\\$&")} (0x[0-9a-fA-F]{40})`).exec(out);
      addr[key] = m![1] as Address;
    }
  }, 120_000);

  afterAll(() => {
    anvil?.kill();
    rmSync(join(CONTRACTS, "broadcast"), { recursive: true, force: true });
  });

  const club = "fb:arsenal";

  test("oracle-pusher-ely: two TypeScript signatures accepted by ClubOracle; clamp converges", async () => {
    const client = new ElysiumOracleClient({ chainId: 99801, oracle: addr.oracle!, signerA, signerB, wallet: wallet(deployer), publicClient: pub as never, dryRun: false });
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
    for (let i = 0; i < 5; i++) await pubr.step();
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
    for (const tx of (order as { transactions: { to: Address; data: Hex }[] }).transactions) await pub.waitForTransactionReceipt({ hash: await tw.sendTransaction({ to: tx.to, data: tx.data }) });

    const kv = new MemoryKV();
    const start = await pub.getBlockNumber();
    const idx = new ElysiumIndexer(kv, pub as never, addr.engine!, 1n);
    await idx.sync();
    const open = await idx.openPositions();
    expect(open).toHaveLength(1);
    expect(open[0]!.owner).toBe(trader.address.toLowerCase());
    expect(await idx.volume30d(onchainClubId(club), new Date())).toBeCloseTo(1_996.8, 6); // (1,000 − 1.6 fee) × 2x
    void start;

    // price falls 45% in three clamped results → liquidatable at 10% maintenance
    const client = new ElysiumOracleClient({ chainId: 99801, oracle: addr.oracle!, signerA, signerB, wallet: wallet(deployer), publicClient: pub as never, dryRun: false });
    for (const px of [127.5, 108.375, 82]) await client.push([{ clubId: club, px }]);
    const res = await liquidationPass({ indexer: idx, publicClient: pub as never, wallet: wallet(keeper), engine: addr.engine!, dryRun: false });
    expect(res.liquidated).toEqual([open[0]!.posId]);
    await idx.sync();
    expect(await idx.openPositions()).toHaveLength(0);
    const keeperBal = (await pub.readContract({ address: addr.usdc!, abi: usdcAbi, functionName: "balanceOf", args: [keeper.address] })) as bigint;
    expect(keeperBal).toBeGreaterThan(0n); // 1% bounty
    const can = (await pub.readContract({ address: addr.engine!, abi: perpEngineAbi, functionName: "isLiquidatable", args: [BigInt(open[0]!.posId)] })) as boolean;
    expect(can).toBe(false);
  }, 60_000);
});
