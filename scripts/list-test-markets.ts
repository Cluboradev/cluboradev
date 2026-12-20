/**
 * Test chains only (46630, 99801): lists the e2e test markets "test:e2e-1" .. "test:e2e-<count>"
 * (default 50) that the engine does not list yet, through the deployment's 0-second timelock
 * (scheduleBatch + executeBatch of PerpEngine.listMarkets, sport "test"). The e2e takes a fresh one
 * each run (N-109). For a deployment from before N-109 (one "test:e2e" market), or when the runs
 * have used them all (then raise --count). Proposer password at a hidden prompt.
 *
 * Nothing is sent if the chain is not a test chain, the timelock delay is not 0, or the keystore is
 * not clubora-timelock-proposer. A re-run sends nothing once all are listed. PASS or FAIL.
 *
 *   bun scripts/list-test-markets.ts --chain 46630 [--count 50]
 */
import { createPublicClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, toBytes, type Address, type Hex, type LocalAccount } from "viem";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { networkFor } from "../src/config/networks.ts";
import { accountFor } from "../src/keys/keystore.ts";
import { perpEngineAbi } from "../src/chain/abi.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { TxSender } from "../src/chain/sender.ts";

const engineAbi = parseAbi(["function listMarkets(bytes32[] clubIds, bytes32[] sports)", "function owner() view returns (address)"]);
const timelockAbi = parseAbi([
  "function getMinDelay() view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function PROPOSER_ROLE() view returns (bytes32)",
  "function EXECUTOR_ROLE() view returns (bytes32)",
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);
const ZERO = `0x${"00".repeat(32)}` as Hex;

export interface ListDeps {
  rpcUrl: string;
  chainId: number;
  engine: Address;
  timelock: Address;
  proposerAddr: Address;
  proposer: () => Promise<LocalAccount | undefined>;
  count?: number;
  log?: (s: string) => void;
}

export async function listTestMarkets(d: ListDeps): Promise<boolean> {
  const log = d.log ?? console.log;
  const fail = (why: string) => (log(`FAIL: ${why}; nothing sent`), false);
  const net = networkFor(d.chainId);
  if (net.mainnet || ![46630, 99801].includes(d.chainId)) return fail(`chain ${d.chainId} is not a test chain (46630 or 99801)`);
  const pub = createPublicClient({ transport: http(d.rpcUrl), pollingInterval: 1_000 });
  if ((await pub.getChainId()) !== d.chainId) return fail(`the RPC does not serve chain ${d.chainId}`);
  const count = d.count ?? 50;
  const names = Array.from({ length: count }, (_, i) => `test:e2e-${i + 1}`);
  const listed = await Promise.all(names.map(async (c) => ((await pub.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "markets", args: [onchainClubId(c)] })) as readonly unknown[])[0] as boolean));
  const todo = names.filter((_, i) => !listed[i]);
  if (!todo.length) {
    log(`all ${count} e2e markets already listed: nothing sent\nPASS`);
    return true;
  }
  if (getAddress((await pub.readContract({ address: d.engine, abi: engineAbi, functionName: "owner" })) as Address) !== getAddress(d.timelock)) return fail("the engine's owner is not this timelock");
  const delay = (await pub.readContract({ address: d.timelock, abi: timelockAbi, functionName: "getMinDelay" })) as bigint;
  if (delay !== 0n) return fail(`the timelock delay is ${delay} seconds, not 0`);
  const role = async (fn: "PROPOSER_ROLE" | "EXECUTOR_ROLE") => (await pub.readContract({ address: d.timelock, abi: timelockAbi, functionName: "hasRole", args: [(await pub.readContract({ address: d.timelock, abi: timelockAbi, functionName: fn })) as Hex, d.proposerAddr] })) as boolean;
  if (!(await role("PROPOSER_ROLE")) || !(await role("EXECUTOR_ROLE"))) return fail(`${d.proposerAddr} is not the timelock's proposer and executor`);
  const account = await d.proposer();
  if (!account) return fail("proposer keystore not available");
  if (getAddress(account.address) !== getAddress(d.proposerAddr)) return fail(`keystore address ${account.address} is not clubora-timelock-proposer ${d.proposerAddr}`);

  const sport = keccak256(toBytes("test"));
  const payload = encodeFunctionData({ abi: engineAbi, functionName: "listMarkets", args: [todo.map((c) => onchainClubId(c) as Hex), todo.map(() => sport)] });
  const salt = (await pub.getBlock()).hash!;
  const args = [[d.engine], [0n], [payload], ZERO, salt] as const;
  const sender = new TxSender(pub as never, account, d.chainId, { rpcUrl: d.rpcUrl, log });
  try {
    for (const [fn, a] of [["scheduleBatch", [...args, 0n]], ["executeBatch", args]] as const) {
      const hash = await sender.send({ to: d.timelock, abi: timelockAbi, data: encodeFunctionData({ abi: timelockAbi, functionName: fn, args: a as never }) });
      const r = await pub.waitForTransactionReceipt({ hash });
      log(`  ${fn === "scheduleBatch" ? "scheduled" : "executed "} listMarkets(${todo.length})  ${hash}  ${r.status}`);
      if (r.status !== "success") throw new Error(`${fn} reverted`);
    }
  } catch (e) {
    return (log(`FAIL: ${(e as Error).message.split("\n")[0]}`), false);
  }
  const after = await Promise.all(todo.map(async (c) => ((await pub.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "markets", args: [onchainClubId(c)] })) as readonly unknown[])[0] as boolean));
  const ok = after.every(Boolean);
  log(ok ? `listed ${todo[0]} .. ${todo.at(-1)} (${todo.length})\nPASS` : "FAIL: not every market is listed");
  return ok;
}

if (import.meta.main) {
  const arg = (k: string) => {
    const i = process.argv.indexOf(k);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const chainId = Number(arg("--chain") ?? 46630);
  const root = join(import.meta.dir, "..");
  const recFile = join(root, "contracts", "deployments", `${chainId}.json`);
  if (!existsSync(recFile)) throw new Error(`no deployment record ${recFile}`);
  const rec = JSON.parse(readFileSync(recFile, "utf8")) as { contracts: { perpEngine: Address; timelock: Address } };
  const addrFile = join(root, ".wallets", "clubora-timelock-proposer.addr");
  const ok = await listTestMarkets({
    rpcUrl: networkFor(chainId).rpcUrl || process.env.ELYSIUM_RPC_URL || "",
    chainId,
    engine: rec.contracts.perpEngine,
    timelock: rec.contracts.timelock,
    proposerAddr: (existsSync(addrFile) ? readFileSync(addrFile, "utf8").trim() : "0x0000000000000000000000000000000000000000") as Address,
    proposer: () => accountFor("TIMELOCK_PROPOSER", { TIMELOCK_PROPOSER_KEYSTORE: "clubora-timelock-proposer" }),
    count: Number(arg("--count") ?? 50),
  });
  process.exit(ok ? 0 : 1);
}
