#!/usr/bin/env bun
/**
 * Test chains only: the Tier-2-only redeploy of 2026-12-21 (SPEC_NOTES N-133, N-134). Tier 2 (ClubOracle,
 * PerpEngine, LiquidityPool, timelock) is deployed again with the existing test USDC and FeeRouter; the
 * $CLBR suite stays. Two steps after `forge script DeployTier2` and `DemoPositionLock`:
 *
 *   bun scripts/testnet-redeploy.ts wire 46630     proposer password at a hidden prompt
 *     - new timelock: engine.setStaking(the existing CLBRStaking);
 *     - old timelock (the current owner of CLBRStaking and PromotionVotes): transferOwnership to the new one.
 *     Each through schedule and execute on a 0-second timelock; refused unless every address matches the
 *     broadcast records, the record and the chain. A re-run sends nothing once done.
 *
 *   bun scripts/testnet-redeploy.ts record 46630   reads only; writes contracts/deployments/46630.json
 *     - the new Tier 2 addresses, blocks and creation txs; the old ones under `retired`;
 *     - the PositionLock demo (test position NFT, 46630 has no Uniswap) under `positionLock`;
 *     - the roles read again from the chain; Sourcify reset until verify-sourcify.ts runs.
 *
 * Public addresses only; no key is printed.
 */
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, parseAbi, type Address, type Hex, type LocalAccount } from "viem";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { networkFor } from "../src/config/networks.ts";
import { accountFor } from "../src/keys/keystore.ts";

const ROOT = join(import.meta.dir, "..");
const C = process.env.CLUBORA_CONTRACTS_DIR || join(ROOT, "contracts"); // a copy, for the local rehearsal of this redeploy
const ZERO = `0x${"00".repeat(32)}` as Hex;

type Tx = { transactionType: string; contractName?: string; contractAddress?: string; hash?: string; function?: string | null; arguments?: string[] | null };
type Run = { transactions: Tx[]; receipts: { blockNumber: string; transactionHash: string; status: string }[]; timestamp?: number };

const abi = parseAbi([
  "function owner() view returns (address)",
  "function staking() view returns (address)",
  "function setStaking(address)",
  "function transferOwnership(address)",
  "function getMinDelay() view returns (uint256)",
  "function hasRole(bytes32, address) view returns (bool)",
  "function PROPOSER_ROLE() view returns (bytes32)",
  "function EXECUTOR_ROLE() view returns (bytes32)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function isOperationDone(bytes32 id) view returns (bool)",
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
  "function signerA() view returns (address)",
  "function signerB() view returns (address)",
  "function windowKeeper() view returns (address)",
  "function ownerOf(uint256) view returns (address)",
]);

export function readRun(script: string, chainId: number): Run | undefined {
  const p = join(C, "broadcast", script, String(chainId), "run-latest.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Run) : undefined;
}
const createdTx = (run: Run | undefined, name: string, nth = 0) => run?.transactions.filter((t) => t.transactionType === "CREATE" && t.contractName === name)[nth];
const created = (run: Run | undefined, name: string) => {
  const a = createdTx(run, name)?.contractAddress;
  return a ? getAddress(a) : undefined;
};

/** the new Tier 2 addresses from the DeployTier2 run (no TestnetUSDC in it: the existing one was passed in) */
export function tier2From(run: Run) {
  const out = {
    clubOracle: created(run, "ClubOracle"),
    perpEngine: created(run, "ERC1967Proxy"),
    perpEngineImplementation: created(run, "PerpEngine"),
    liquidityPool: created(run, "LiquidityPool"),
    timelock: created(run, "TimelockController"),
  };
  for (const [k, v] of Object.entries(out)) if (!v) throw new Error(`the DeployTier2 run has no ${k}`);
  if (created(run, "TestnetUSDC")) throw new Error("the DeployTier2 run made a new test USDC: run it with USDC_ADDRESS set to the existing one");
  return out as Record<keyof typeof out, Address>;
}

const recordPath = (chainId: number) => join(C, "deployments", `${chainId}.json`);

function client(chainId: number) {
  const net = networkFor(chainId);
  if (net.mainnet || ![46630, 99801].includes(chainId)) throw new Error(`chain ${chainId} is not a test chain`);
  const rpc = (chainId === 46630 ? process.env.RH_TESTNET_RPC_URL : process.env.ELYSIUM_TESTNET_RPC_URL) || net.rpcUrl || "";
  const chain = { id: chainId, name: `testnet-${chainId}`, nativeCurrency: { name: net.gasSymbol, symbol: net.gasSymbol, decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
  return { pub: createPublicClient({ chain, transport: http(rpc), pollingInterval: 1_000 }), chain, rpc };
}

export async function wire(chainId: number, proposer: () => Promise<LocalAccount | undefined>, log = console.log): Promise<boolean> {
  const fail = (why: string) => (log(`FAIL: ${why}; nothing more sent`), false);
  const { pub, chain, rpc } = client(chainId);
  if ((await pub.getChainId()) !== chainId) return fail(`the RPC is not chain ${chainId}`);
  const run = readRun("DeployTier2.s.sol", chainId);
  if (!run) return fail("no DeployTier2 run");
  const t2 = tier2From(run);
  const rec = JSON.parse(readFileSync(recordPath(chainId), "utf8"));
  const staking = getAddress(rec.contracts.clbrStaking) as Address;
  const votes = getAddress(rec.contracts.promotionVotes) as Address;
  const read = <T>(address: Address, functionName: string, args: unknown[] = []) => pub.readContract({ address, abi, functionName: functionName as never, args: args as never }) as Promise<T>;
  if (getAddress(await read<Address>(t2.perpEngine, "owner")) !== t2.timelock) return fail("the new engine's owner is not the new timelock");
  const oldTl = getAddress(await read<Address>(staking, "owner"));
  const votesOwner = getAddress(await read<Address>(votes, "owner"));
  log(`new engine ${t2.perpEngine}\nnew timelock ${t2.timelock}\nCLBRStaking ${staking} (owner ${oldTl})\nPromotionVotes ${votes} (owner ${votesOwner})`);

  const account = await proposer();
  if (!account) return fail("proposer keystore not available");
  const w = createWalletClient({ account, chain, transport: http(rpc) });
  const through = async (tl: Address, targets: Address[], payloads: Hex[], what: string) => {
    if ((await read<bigint>(tl, "getMinDelay")) !== 0n) throw new Error(`timelock ${tl} has a delay: not a test timelock`);
    const [pr, ex] = [await read<Hex>(tl, "PROPOSER_ROLE"), await read<Hex>(tl, "EXECUTOR_ROLE")];
    if (!(await read<boolean>(tl, "hasRole", [pr, account.address])) || !(await read<boolean>(tl, "hasRole", [ex, account.address]))) throw new Error(`${account.address} is not proposer and executor of ${tl}`);
    const values = targets.map(() => 0n);
    const salt = (await pub.getBlock()).hash!;
    for (const fn of ["scheduleBatch", "executeBatch"] as const) {
      const args = fn === "scheduleBatch" ? [targets, values, payloads, ZERO, salt, 0n] : [targets, values, payloads, ZERO, salt];
      const hash = await w.writeContract({ address: tl, abi, functionName: fn, args: args as never });
      const r = await pub.waitForTransactionReceipt({ hash });
      log(`  ${what}: ${fn === "scheduleBatch" ? "scheduled" : "executed "} ${hash} ${r.status}`);
      if (r.status !== "success") throw new Error(`${fn} reverted`);
    }
    if (!(await read<boolean>(tl, "isOperationDone", [await read<Hex>(tl, "hashOperationBatch", [targets, values, payloads, ZERO, salt])]))) throw new Error(`${what}: not done`);
  };
  try {
    if (getAddress(await read<Address>(t2.perpEngine, "staking")) !== staking) await through(t2.timelock, [t2.perpEngine], [encodeFunctionData({ abi, functionName: "setStaking", args: [staking] })], "engine.setStaking");
    else log("  engine.setStaking: already set");
    const moves: Address[] = [];
    if (oldTl !== t2.timelock) moves.push(staking);
    if (votesOwner !== t2.timelock) {
      if (votesOwner !== oldTl) return fail(`PromotionVotes is owned by ${votesOwner}, not by ${oldTl}`);
      moves.push(votes);
    }
    if (moves.length) {
      if (getAddress(rec.contracts.timelock) !== oldTl) return fail(`the current owner ${oldTl} is not the record's timelock ${rec.contracts.timelock}`);
      await through(oldTl, moves, moves.map(() => encodeFunctionData({ abi, functionName: "transferOwnership", args: [t2.timelock] })), "ownership to the new timelock");
    } else log("  ownership: already with the new timelock");
  } catch (e) {
    return fail((e as Error).message.split("\n")[0]!);
  }
  const ok = getAddress(await read<Address>(t2.perpEngine, "staking")) === staking && getAddress(await read<Address>(staking, "owner")) === t2.timelock && getAddress(await read<Address>(votes, "owner")) === t2.timelock;
  log(ok ? "on chain: engine.staking() = CLBRStaking; CLBRStaking and PromotionVotes owned by the new timelock\nPASS" : "FAIL: the chain does not show the wiring");
  return ok;
}

export async function record(chainId: number, log = console.log): Promise<void> {
  const { pub } = client(chainId);
  const run = readRun("DeployTier2.s.sol", chainId);
  if (!run) throw new Error("no DeployTier2 run");
  const t2 = tier2From(run);
  const demo = readRun("DemoPositionLock.s.sol", chainId);
  const p = recordPath(chainId);
  const rec = JSON.parse(readFileSync(p, "utf8"));
  if (getAddress(rec.contracts.clubOracle) === t2.clubOracle) {
    log("the record already has this Tier 2: only the lock and the roles are refreshed");
  } else {
    const day = new Date().toISOString().slice(0, 10);
    rec.retired = rec.retired ?? {};
    rec.retired[`${day} Tier 2 redeploy (N-133)`] = {
      ...Object.fromEntries(Object.keys(t2).map((k) => [k, rec.contracts[k]])),
      why: "LiquidityPool deposits priced at the marked value and refused while a result is public but not priced (review M-1, M-2); PerpEngine.setPool is one-shot, so Tier 2 was deployed again as a whole. Test USDC and the $CLBR suite kept.",
      sourceVerified: rec.sourceVerified,
      commit: rec.commit,
    };
    for (const [k, v] of Object.entries(t2)) rec.contracts[k] = v.toLowerCase();
    const blocks = run.receipts.map((r) => Number(BigInt(r.blockNumber)));
    rec.blocks.tier2 = [Math.min(...blocks), Math.max(...blocks)];
    rec.blocks.indexFrom = Math.min(...blocks);
    const tx = (name: string) => createdTx(run, name)?.hash;
    Object.assign(rec.creationTxs, { clubOracle: tx("ClubOracle"), perpEngine: tx("ERC1967Proxy"), perpEngineImplementation: tx("PerpEngine"), liquidityPool: tx("LiquidityPool"), timelock: tx("TimelockController") });
    const full = execSync("git rev-parse HEAD", { cwd: ROOT }).toString().trim();
    rec.commit = full.slice(0, 7);
    rec.commitFull = full;
    // sourceTag stays: the kept test USDC and $CLBR suite were built from it (metadata-only difference); the new
    // Tier 2 is built from this commit and must match exactly
    rec.sourceNote = `Tier 2 (ClubOracle, PerpEngine, LiquidityPool, timelock) built from commit ${full.slice(0, 7)} with the pool fixes of the 2026-12-21 reviews (N-133, N-135, N-136); the test USDC and the $CLBR suite are from tag v0.4.0-testnet and the 2026-12-12 buyback redeploy (retired list)`;
    rec.deployedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    rec.sourceVerified = false;
    for (const note of ["N-133 (deposits at the marked value, refused while a result is public but not priced) and N-134 (pool position lock)", "N-135 (withdrawals queue during a match lock, a 0.1% exposure floor, 15% maintenance margin)", "N-136 (a queued withdrawal is paid only when one made then would be paid at once)"])
      if (!String(rec.ownerApprovedChanges).includes(note)) rec.ownerApprovedChanges = `${rec.ownerApprovedChanges}; ${note}`;
    rec.timelockCalls = `${rec.timelockCalls}; ${day}: engine.setStaking through the new timelock, CLBRStaking and PromotionVotes ownership moved from the old timelock to the new one (scripts/testnet-redeploy.ts wire)`;
  }
  if (demo) {
    const lock = created(demo, "PositionLock")!;
    const nft = created(demo, "TestPositionNFT")!;
    const lockAbi = parseAbi(["function feeRecipient() view returns (address)", "function positionManager() view returns (address)"]);
    rec.positionLock = {
      address: lock.toLowerCase(),
      positionManager: nft.toLowerCase(),
      positionId: "1",
      feeRecipient: getAddress((await pub.readContract({ address: lock, abi: lockAbi, functionName: "feeRecipient" })) as string).toLowerCase(),
      note: "test position NFT (TestPositionNFT, contracts/script/DemoPositionLock.s.sol): 46630 has no Uniswap; the real v4 position is shown on the mainnet fork rehearsal",
    };
    rec.creationTxs.positionLock = createdTx(demo, "PositionLock")?.hash;
    rec.creationTxs.testPositionNft = createdTx(demo, "TestPositionNFT")?.hash;
  }
  // the roles held by the old timelock are now the new timelock's (check-deploy reads every holder from the chain)
  const tl = getAddress(rec.contracts.timelock);
  for (const r of rec.roles as { label: string; holder: string }[]) if (r.label === "TimelockController") r.holder = tl;
  writeFileSync(`${p}.prev`, readFileSync(p));
  writeFileSync(p, JSON.stringify(rec, null, 2) + "\n");
  log(`wrote ${p} (old copy ${p}.prev)`);
  for (const [k, v] of Object.entries(t2)) log(`  ${k.padEnd(26)} ${v}`);
  if (rec.positionLock) log(`  ${"positionLock".padEnd(26)} ${rec.positionLock.address} (position ${rec.positionLock.positionId} on ${rec.positionLock.positionManager})`);
}

if (import.meta.main) {
  const [cmd, chainArg] = process.argv.slice(2);
  const chainId = Number(chainArg ?? 46630);
  if (cmd === "wire") process.exit((await wire(chainId, () => accountFor("TIMELOCK_PROPOSER", { TIMELOCK_PROPOSER_KEYSTORE: "clubora-timelock-proposer" }))) ? 0 : 1);
  else if (cmd === "record") await record(chainId);
  else {
    console.error("usage: bun scripts/testnet-redeploy.ts wire|record 46630");
    process.exit(1);
  }
}
