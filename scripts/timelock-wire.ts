/**
 * Test chains only (46630, 99801): schedules AND executes the two engine calls the $CLBR suite deploy
 * printed (setStaking, and setParams with feeRecipient = FeeRouter) on a 0-second timelock (N-085),
 * then checks on chain that the engine's staking and fee recipient are set. PASS or FAIL.
 *
 * The calls come from the deploy output (the log saved by the deploy box), and are refused unless they
 * match what is recomputed from the deploy records and the chain. Nothing is sent if the timelock delay
 * is not 0, if the chain is not a test chain, or if the proposer keystore is not
 * clubora-timelock-proposer. Proposer password at a hidden prompt. A re-run sends nothing once both
 * are set.
 *
 *   bun scripts/timelock-wire.ts --chain 46630
 */
import { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, getAddress, type Address, type Hex, type LocalAccount } from "viem";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { networkFor } from "../src/config/networks.ts";
import { accountFor } from "../src/keys/keystore.ts";
import { readRun, created } from "./deployed-env.ts";

const engineAbi = parseAbi([
  "function setStaking(address _staking)",
  "function setParams(address _oracle, address _feeRecipient, uint256 _maintenanceBps, uint256 _maxFundingPerDay1e18)",
  "function staking() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function oracle() view returns (address)",
  "function maintenanceBps() view returns (uint256)",
  "function maxFundingPerDay1e18() view returns (uint256)",
  "function owner() view returns (address)",
]);
const timelockAbi = parseAbi([
  "function getMinDelay() view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function PROPOSER_ROLE() view returns (bytes32)",
  "function EXECUTOR_ROLE() view returns (bytes32)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function isOperation(bytes32 id) view returns (bool)",
  "function isOperationDone(bytes32 id) view returns (bool)",
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);
const ZERO = `0x${"00".repeat(32)}` as Hex;

/** The two hex call lines printed by DeployToken ("timelock call 1 …" / "timelock call 2 …"). */
export function printedCalls(log: string): [Hex, Hex] | undefined {
  const c1 = /timelock call 1[^\n]*\n\s*(0x[0-9a-fA-F]+)/.exec(log)?.[1];
  const c2 = /timelock call 2[^\n]*\n\s*(0x[0-9a-fA-F]+)/.exec(log)?.[1];
  return c1 && c2 ? [c1.toLowerCase() as Hex, c2.toLowerCase() as Hex] : undefined;
}

export interface WireDeps {
  rpcUrl: string;
  chainId: number;
  contractsDir: string;
  broadcastDir?: string;
  deployLog: string; // path of the saved DeployToken output
  proposerAddr: Address; // .wallets/clubora-timelock-proposer.addr
  proposer: () => Promise<LocalAccount | undefined>;
  log?: (s: string) => void;
}

export async function wire(d: WireDeps): Promise<boolean> {
  const log = d.log ?? console.log;
  const fail = (why: string) => (log(`FAIL: ${why}; nothing sent`), false);
  const net = networkFor(d.chainId);
  if (net.mainnet || ![46630, 99801].includes(d.chainId)) return fail(`chain ${d.chainId} is not a test chain (46630 or 99801)`);
  const pub = createPublicClient({ transport: http(d.rpcUrl), pollingInterval: 1_000 });
  const live = await pub.getChainId();
  if (live !== d.chainId) return fail(`the RPC serves chain ${live}, not ${d.chainId}`);

  const tier2 = readRun(d.contractsDir, "DeployTier2.s.sol", d.chainId, d.broadcastDir);
  const token = readRun(d.contractsDir, "DeployToken.s.sol", d.chainId, d.broadcastDir);
  const timelock = created(tier2, "TimelockController") as Address | undefined;
  const engine = created(tier2, "ERC1967Proxy") as Address | undefined;
  const staking = created(token, "CLBRStaking") as Address | undefined;
  const router = created(token, "FeeRouter") as Address | undefined;
  if (!timelock || !engine) return fail(`no Tier 2 deploy record for chain ${d.chainId}`);
  if (!staking || !router) return fail(`no $CLBR suite deploy record for chain ${d.chainId}`);
  if (!existsSync(d.deployLog)) return fail(`no saved deploy output at ${d.deployLog}`);
  const calls = printedCalls(readFileSync(d.deployLog, "utf8"));
  if (!calls) return fail("the saved deploy output has no timelock call lines");

  const read = <T>(functionName: string, args: unknown[] = [], address: Address = engine, abi: readonly unknown[] = engineAbi) => pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;
  const expected: [Hex, Hex] = [
    encodeFunctionData({ abi: engineAbi, functionName: "setStaking", args: [staking] }),
    encodeFunctionData({ abi: engineAbi, functionName: "setParams", args: [await read<Address>("oracle"), router, await read<bigint>("maintenanceBps"), await read<bigint>("maxFundingPerDay1e18")] }),
  ];
  if (calls[0] !== expected[0].toLowerCase() || calls[1] !== expected[1].toLowerCase()) return fail("the printed calls do not match the deploy records and the chain (an older deploy output?)");
  log(`engine ${engine}\ntimelock ${timelock}\ncall 1 setStaking(${staking})\ncall 2 setParams(feeRecipient = FeeRouter ${router})`);

  const isSet = async () => getAddress(await read<Address>("staking")) === getAddress(staking) && getAddress(await read<Address>("feeRecipient")) === getAddress(router);
  if (await isSet()) {
    log("staking and fee recipient already set: nothing sent\nPASS");
    return true;
  }
  if (getAddress(await read<Address>("owner")) !== getAddress(timelock)) return fail("the engine's owner is not this timelock");
  const delay = await read<bigint>("getMinDelay", [], timelock, timelockAbi);
  if (delay !== 0n) return fail(`the timelock delay is ${delay} seconds, not 0 (redeploy Tier 2 with the test-only setting)`);
  const [pr, ex] = [await read<Hex>("PROPOSER_ROLE", [], timelock, timelockAbi), await read<Hex>("EXECUTOR_ROLE", [], timelock, timelockAbi)];
  if (!(await read<boolean>("hasRole", [pr, d.proposerAddr], timelock, timelockAbi)) || !(await read<boolean>("hasRole", [ex, d.proposerAddr], timelock, timelockAbi))) return fail(`${d.proposerAddr} is not the timelock's proposer and executor`);

  const account = await d.proposer();
  if (!account) return fail("proposer keystore not available");
  if (getAddress(account.address) !== getAddress(d.proposerAddr)) return fail(`keystore address ${account.address} is not clubora-timelock-proposer ${d.proposerAddr}`);
  const chain = { id: d.chainId, name: `testnet-${d.chainId}`, nativeCurrency: { name: net.gasSymbol, symbol: net.gasSymbol, decimals: 18 }, rpcUrls: { default: { http: [d.rpcUrl] } } } as const;
  const w = createWalletClient({ account, chain, transport: http(d.rpcUrl) });
  const targets = [engine, engine];
  const values = [0n, 0n];
  const payloads = [...calls];
  const salt = (await pub.getBlock()).hash!; // fresh per run, so a re-run after a partial failure schedules a new operation
  const id = await read<Hex>("hashOperationBatch", [targets, values, payloads, ZERO, salt], timelock, timelockAbi);
  const send = async (functionName: "scheduleBatch" | "executeBatch", args: unknown[]) => {
    const hash = await w.writeContract({ address: timelock, abi: timelockAbi, functionName, args: args as never });
    const r = await pub.waitForTransactionReceipt({ hash });
    log(`  ${functionName === "scheduleBatch" ? "scheduled" : "executed "} both calls  ${hash}  ${r.status}`);
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
  };
  try {
    await send("scheduleBatch", [targets, values, payloads, ZERO, salt, 0n]);
    await send("executeBatch", [targets, values, payloads, ZERO, salt]);
  } catch (e) {
    log(`FAIL: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
  const done = await read<boolean>("isOperationDone", [id], timelock, timelockAbi);
  const st = await read<Address>("staking");
  const fr = await read<Address>("feeRecipient");
  log(`on chain: engine.staking() = ${st}\non chain: engine.feeRecipient() = ${fr}`);
  const ok = done && (await isSet());
  log(ok ? "PASS" : "FAIL: the engine's staking or fee recipient is not set");
  return ok;
}

if (import.meta.main) {
  const i = process.argv.indexOf("--chain");
  const chainId = i > 0 ? Number(process.argv[i + 1]) : 46630;
  const root = join(import.meta.dir, "..");
  const net = networkFor(chainId);
  const addrFile = join(root, ".wallets", "clubora-timelock-proposer.addr");
  const ok = await wire({
    rpcUrl: (chainId === 46630 ? process.env.RH_TESTNET_RPC_URL : process.env.ELYSIUM_TESTNET_RPC_URL) || net.rpcUrl || "",
    chainId,
    contractsDir: join(root, "contracts"),
    deployLog: join(root, "contracts", `deploy-token-${chainId}.log`),
    proposerAddr: (existsSync(addrFile) ? readFileSync(addrFile, "utf8").trim() : "0x0000000000000000000000000000000000000000") as Address,
    proposer: () => accountFor("TIMELOCK_PROPOSER", { TIMELOCK_PROPOSER_KEYSTORE: "clubora-timelock-proposer" }),
  });
  process.exit(ok ? 0 : 1);
}
