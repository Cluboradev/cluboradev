/**
 * Measures deploy and running gas for a testnet target on a LOCAL anvil fork of that chain (nothing
 * is sent to the real chain; anvil's public dev keys pay on the fork). Then it reads, from the live
 * chain (read-only calls), the gas price and the Arbitrum L1 data component of each transaction
 * (NodeInterface 0xC8 gasEstimateL1Component), which an anvil fork does not charge.
 *
 *   bun scripts/measure-gas.ts --chain 46630     (or 99801)
 */
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, decodeFunctionData, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { devKey } from "../test/helpers/dev-keys.ts";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { networkFor } from "../src/config/networks.ts";
import { ElysiumOracleClient } from "../src/oracle/elysium.ts";
import { buildOrder } from "../src/orders/build.ts";
import { clubOracleAbi, perpEngineAbi, liquidityPoolAbi } from "../src/chain/abi.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { ElysiumIndexer } from "../src/indexer/elysium.ts";
import { liquidationPass } from "../src/keepers/liquidator.ts";
import { MemoryKV } from "../src/infra/kv.ts";

const arg = (k: string) => process.argv[process.argv.indexOf(k) + 1];
const chainId = Number(arg("--chain") ?? "46630");
const net = networkFor(chainId);
if (net.mainnet || !net.rpcUrl) throw new Error("testnet targets only");
const LIVE = net.rpcUrl;
const PORT = 18_600;
const RPC = `http://127.0.0.1:${PORT}`;
const CONTRACTS = join(import.meta.dir, "../contracts");
const BROADCAST = mkdtempSync(join(tmpdir(), "clubora-measure-")); // keeps real deploy records untouched
// anvil's well-known development keys (public; local fork only)
const K = [0, 1, 2, 3, 4].map(devKey);
const [deployer, signerA, signerB, trader, keeper] = K.map((k) => privateKeyToAccount(k)) as [ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>];

const anvil = Bun.spawn(["anvil", "--fork-url", LIVE, "--port", String(PORT), "--silent"], { stdout: "ignore", stderr: "ignore" });
const chain = { id: chainId, name: "fork", nativeCurrency: { name: net.gasSymbol, symbol: net.gasSymbol, decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 200 });
const live = createPublicClient({ transport: http(LIVE) });
const wallet = (a: typeof deployer) => createWalletClient({ account: a, chain, transport: http(RPC) });
const usdcAbi = parseAbi(["function mint(address to, uint256 amount)", "function approve(address,uint256) returns (bool)"]);
const timelockAbi = parseAbi(["function schedule(address,uint256,bytes,bytes32,bytes32,uint256)", "function execute(address,uint256,bytes,bytes32,bytes32) payable"]);
const nodeInterface = parseAbi(["function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)"]);

try {
  for (let i = 0; ; i++) {
    try {
      if ((await pub.getChainId()) === chainId) break;
    } catch {}
    if (i > 100) throw new Error("anvil fork did not start");
    await Bun.sleep(200);
  }
  const startBlock = await pub.getBlockNumber();
  const forge = (script: string, tc: string, env: Record<string, string>) => {
    const p = Bun.spawnSync(["forge", "script", script, "--tc", tc, "--rpc-url", RPC, "--broadcast", "--private-key", K[0]!, "--slow"], { cwd: CONTRACTS, env: { ...process.env, ...env, FOUNDRY_BROADCAST: BROADCAST } });
    const out = p.stdout.toString();
    if (p.exitCode !== 0) throw new Error(out + p.stderr.toString());
    return out;
  };
  const pick = (out: string, label: string) => new RegExp(`${label.replace(/[()]/g, "\\$&")} (0x[0-9a-fA-F]{40})`).exec(out)![1] as Address;

  const t2 = forge("script/DeployTier2.s.sol", "DeployTier2", { ORACLE_SIGNER_A: signerA.address, ORACLE_SIGNER_B: signerB.address, TIMELOCK_PROPOSER: deployer.address, FEE_RECIPIENT: deployer.address, WINDOW_KEEPER: keeper.address, USDC_ADDRESS: "" });
  const a = { usdc: pick(t2, "USDC"), oracle: pick(t2, "ClubOracle"), engine: pick(t2, "PerpEngine (proxy)"), pool: pick(t2, "LiquidityPool"), timelock: pick(t2, "Timelock (48h)") };
  const afterTier2 = await pub.getBlockNumber();
  const tok = forge("script/DeployToken.s.sol", "DeployToken", {
    USDC_ADDRESS: a.usdc, ELYSIUM_ENGINE: a.engine, CLBR_TREASURY: deployer.address, CLBR_SUPPLY: "1000000000000000000000000000", OPS_INSURANCE: deployer.address,
    PROMOTION_ADMIN: deployer.address, SWAP_ROUTER: deployer.address, BUYBACK_KEEPER: deployer.address, STAKING_TIER_MIN: "1000000000000000000000,10000000000000000000000", STAKING_TIER_DISCOUNT_BPS: "1000,2500",
  });
  const afterToken = await pub.getBlockNumber();
  const calls = [...tok.matchAll(/timelock call \d[^\n]*\n\s*(0x[0-9a-f]+)/g)].map((m) => m[1] as Hex);

  // running gas: oracle posts + HOLD, LP deposit, a trade, result window, liquidation, timelock
  const club = "fb:arsenal";
  const oracle = new ElysiumOracleClient({ chainId, oracle: a.oracle, signerA, signerB, wallet: wallet(deployer), publicClient: pub as never, dryRun: false });
  await oracle.push([{ clubId: club, px: 100 }]);
  await oracle.setHold(club, true);
  await oracle.setHold(club, false);
  const w = wallet(deployer);
  for (const [address, abi, functionName, args] of [
    [a.usdc, usdcAbi, "mint", [deployer.address, 10n ** 12n]],
    [a.usdc, usdcAbi, "approve", [a.pool, 2n ** 255n]],
    [a.pool, liquidityPoolAbi, "deposit", [10n ** 12n]],
    [a.usdc, usdcAbi, "mint", [trader.address, 10n ** 9n]],
  ] as const) await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) });
  const order = buildOrder({ tier: 2, clubId: club, side: "long", user: trader.address, amount: String(10n ** 9n), leverage: 2 }, { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId, engine: a.engine, usdc: a.usdc } });
  for (const tx of (order as { transactions: { to: Address; data: Hex }[] }).transactions) await pub.waitForTransactionReceipt({ hash: await wallet(trader).sendTransaction({ to: tx.to, data: tx.data }) });
  const now = Number((await pub.getBlock()).timestamp);
  await pub.waitForTransactionReceipt({ hash: await wallet(keeper).writeContract({ address: a.pool, abi: liquidityPoolAbi, functionName: "openWindow", args: [onchainClubId(club), BigInt(now + 600)] }) });
  for (const px of [85, 72.25, 61.42, 55]) await oracle.push([{ clubId: club, px }]);
  const idx = new ElysiumIndexer(new MemoryKV(), pub as never, a.engine, startBlock);
  await idx.sync();
  await liquidationPass({ indexer: idx, publicClient: pub as never, wallet: wallet(keeper), engine: a.engine, dryRun: false });
  const salt = `0x${"00".repeat(31)}01` as Hex;
  const zero = `0x${"00".repeat(32)}` as Hex;
  for (const c of calls) await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: a.timelock, abi: timelockAbi, functionName: "schedule", args: [a.engine, 0n, c, zero, salt, 172800n] }) });
  await pub.request({ method: "evm_increaseTime" as never, params: [172801] as never });
  for (const c of calls) await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: a.timelock, abi: timelockAbi, functionName: "execute", args: [a.engine, 0n, c, zero, salt] }) });

  // collect every transaction on the fork, label it, and add the live L1 data component
  const abis = [clubOracleAbi, perpEngineAbi, liquidityPoolAbi, timelockAbi, usdcAbi];
  const label = (input: Hex) => {
    for (const abi of abis) {
      try {
        return decodeFunctionData({ abi: abi as never, data: input }).functionName as string;
      } catch {}
    }
    return "other";
  };
  const totals = new Map<string, { n: number; l2: bigint; l1: bigint }>();
  const add = (k: string, l2: bigint, l1: bigint) => {
    const t = totals.get(k) ?? { n: 0, l2: 0n, l1: 0n };
    totals.set(k, { n: t.n + 1, l2: t.l2 + l2, l1: t.l1 + l1 });
  };
  let l1Errors = 0;
  const end = await pub.getBlockNumber();
  for (let b = startBlock + 1n; b <= end; b++) {
    const blk = await pub.getBlock({ blockNumber: b, includeTransactions: true });
    for (const tx of blk.transactions) {
      const r = await pub.getTransactionReceipt({ hash: tx.hash });
      let l1 = 0n;
      try {
        const sim = await live.simulateContract({ address: "0x00000000000000000000000000000000000000C8", abi: nodeInterface, functionName: "gasEstimateL1Component", args: [tx.to ?? "0x0000000000000000000000000000000000000000", !tx.to, tx.input] });
        l1 = sim.result[0];
      } catch (e) {
        l1Errors++;
        if (l1Errors === 1) console.error("L1 component not available:", (e as Error).message.split("\n")[0]);
      }
      const k = b <= afterTier2 ? "deploy: Tier 2" : b <= afterToken ? "deploy: $CLBR suite" : tx.to ? label(tx.input) : "create";
      add(k, r.gasUsed, l1);
    }
  }
  const gasPrice = await live.getGasPrice();
  console.log(`chain ${chainId} live gas price ${Number(gasPrice) / 1e9} gwei`);
  console.log(`${"item".padEnd(22)} ${"txs".padStart(4)} ${"gas each (exec)".padStart(16)} ${"+L1 each".padStart(10)} ${"cost each".padStart(22)}`);
  for (const [k, t] of totals) {
    const each = (t.l2 + t.l1) / BigInt(t.n);
    const big = k.startsWith("deploy");
    const l2 = big ? t.l2 : t.l2 / BigInt(t.n);
    const l1 = big ? t.l1 : t.l1 / BigInt(t.n);
    console.log(`${k.padEnd(22)} ${String(t.n).padStart(4)} ${l2.toLocaleString().padStart(16)} ${l1.toLocaleString().padStart(10)} ${(formatEther((big ? t.l2 + t.l1 : each) * gasPrice) + " " + net.gasSymbol).padStart(22)}${big ? "  (total)" : ""}`);
  }
} finally {
  anvil.kill();
  rmSync(BROADCAST, { recursive: true, force: true });
}
