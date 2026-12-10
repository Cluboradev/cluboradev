/**
 * Splits testnet gas from clubora-deployer to the service wallets, on two testnets only:
 *   Elysium testnet 99801 (HYPE): pusher 0.1 · window keeper 0.05 · liquidator 0.02 ·
 *     timelock proposer 0.01 · deployer keeps ≥ 0.05
 *   test-only Orbit testnet 46630 (ETH, docs/TESTNET.md, N-084): pusher 0.01 · window keeper 0.005 ·
 *     liquidator 0.002 · timelock proposer 0.001 · deployer keeps ≥ 0.005
 * Any other chain is refused, and so is an RPC that serves a different chain than asked for.
 * Each wallet is topped up to its target (a re-run never sends twice). Nothing is sent unless the
 * deployer can cover every top-up plus gas and still keep its reserve. Deployer password at a
 * hidden prompt. Prints balances before and after, then PASS or FAIL.
 *
 *   bun scripts/fund-split.ts                 (99801)
 *   bun scripts/fund-split.ts --chain 46630
 */
import { createPublicClient, createWalletClient, http, formatEther, parseEther, type Address, type LocalAccount } from "viem";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountFor } from "../src/keys/keystore.ts";
import { TEST_ONLY_NETWORKS } from "../src/config/test-networks.ts";

export const ELYSIUM_TESTNET = 99801;
export const TEST_ONLY_TESTNET = 46630;
type Plan = { symbol: string; targets: { name: string; amount: bigint }[]; keeps: bigint };
const plan = (symbol: string, [p, w, l, t, k]: string[]): Plan => ({
  symbol,
  targets: [
    { name: "clubora-pusher", amount: parseEther(p!) },
    { name: "clubora-window-keeper", amount: parseEther(w!) },
    { name: "clubora-liquidator", amount: parseEther(l!) },
    { name: "clubora-timelock-proposer", amount: parseEther(t!) },
  ],
  keeps: parseEther(k!),
});
/** amounts from measured gas (docs/TESTNET.md; scripts/measure-gas.ts) */
export const PLANS: Record<number, Plan> = {
  [ELYSIUM_TESTNET]: plan("HYPE", ["0.1", "0.05", "0.02", "0.01", "0.05"]),
  [TEST_ONLY_TESTNET]: plan("ETH", ["0.01", "0.005", "0.002", "0.001", "0.005"]),
};
export const TARGETS = PLANS[ELYSIUM_TESTNET]!.targets;
export const DEPLOYER_KEEPS = PLANS[ELYSIUM_TESTNET]!.keeps;
const GAS_PER_TRANSFER = 21_000n;

export interface SplitDeps {
  rpcUrl: string;
  chainId?: number; // the chain asked for (default 99801)
  walletsDir: string;
  deployer: () => Promise<LocalAccount | undefined>;
  log?: (s: string) => void;
}

export async function fundSplit(d: SplitDeps): Promise<boolean> {
  const log = d.log ?? console.log;
  const pub = createPublicClient({ transport: http(d.rpcUrl), pollingInterval: 1_000 });
  const want = d.chainId ?? ELYSIUM_TESTNET;
  const p = PLANS[want];
  if (!p) {
    log(`FAIL: chain ${want} is not allowed (${Object.keys(PLANS).join(" or ")} only); nothing sent`);
    return false;
  }
  const chainId = await pub.getChainId();
  if (chainId !== want) {
    log(`FAIL: chain ${chainId} is not testnet ${want}; nothing sent`);
    return false;
  }
  const { symbol, targets: TARGETS, keeps: DEPLOYER_KEEPS } = p;
  const addr = (n: string) => readFileSync(join(d.walletsDir, `${n}.addr`), "utf8").trim() as Address;
  const deployerAddr = addr("clubora-deployer");
  const rows = [{ name: "clubora-deployer", address: deployerAddr }, ...TARGETS.map((t) => ({ name: t.name, address: addr(t.name) }))];
  const balances = async () => Object.fromEntries(await Promise.all(rows.map(async (r) => [r.name, await pub.getBalance({ address: r.address })] as const)));
  const print = (title: string, b: Record<string, bigint>) => {
    log(title);
    for (const r of rows) log(`  ${r.name.padEnd(26)} ${r.address}  ${formatEther(b[r.name]!)} ${symbol}`);
  };

  const before = await balances();
  print("balances before:", before);

  const gasPrice = await pub.getGasPrice();
  const sends = TARGETS.map((t) => ({ ...t, address: addr(t.name), topUp: t.amount > before[t.name]! ? t.amount - before[t.name]! : 0n })).filter((s) => s.topUp > 0n);
  const need = sends.reduce((a, s) => a + s.topUp, 0n) + BigInt(sends.length) * GAS_PER_TRANSFER * gasPrice * 2n;
  if (before["clubora-deployer"]! < need + DEPLOYER_KEEPS) {
    log(`FAIL: deployer has ${formatEther(before["clubora-deployer"]!)} ${symbol}, needs ${formatEther(need + DEPLOYER_KEEPS)} (top-ups + gas + ${formatEther(DEPLOYER_KEEPS)} kept); nothing sent`);
    return false;
  }
  if (sends.length) {
    const account = await d.deployer();
    if (!account) {
      log("FAIL: deployer keystore not available; nothing sent");
      return false;
    }
    if (account.address.toLowerCase() !== deployerAddr.toLowerCase()) {
      log(`FAIL: keystore address ${account.address} is not clubora-deployer ${deployerAddr}; nothing sent`);
      return false;
    }
    const chain = { id: want, name: `testnet-${want}`, nativeCurrency: { name: symbol, symbol, decimals: 18 }, rpcUrls: { default: { http: [d.rpcUrl] } } } as const;
    const wallet = createWalletClient({ account, chain, transport: http(d.rpcUrl) });
    for (const s of sends) {
      const hash = await wallet.sendTransaction({ to: s.address, value: s.topUp, gas: GAS_PER_TRANSFER, gasPrice });
      const r = await pub.waitForTransactionReceipt({ hash });
      log(`  sent ${formatEther(s.topUp)} ${symbol} → ${s.name}  ${hash}  ${r.status}`);
    }
  } else log("all wallets already at their targets; nothing sent");

  const after = await balances();
  print("balances after:", after);
  const ok = TARGETS.every((t) => after[t.name]! >= t.amount) && after["clubora-deployer"]! >= DEPLOYER_KEEPS;
  log(ok ? "PASS" : "FAIL: a wallet is below its target");
  return ok;
}

if (import.meta.main) {
  const i = process.argv.indexOf("--chain");
  const chainId = i > 0 ? Number(process.argv[i + 1]) : ELYSIUM_TESTNET;
  const rpcUrl =
    chainId === TEST_ONLY_TESTNET ? process.env.RH_TESTNET_RPC_URL || TEST_ONLY_NETWORKS[TEST_ONLY_TESTNET].rpcUrl : process.env.ELYSIUM_RPC_URL || "https://testnet-rpc.elysium.kinetiq.xyz";
  const ok = await fundSplit({
    rpcUrl,
    chainId,
    walletsDir: join(import.meta.dir, "..", ".wallets"),
    deployer: () => accountFor("DEPLOYER", { DEPLOYER_KEYSTORE: "clubora-deployer" }),
  });
  process.exit(ok ? 0 : 1);
}
