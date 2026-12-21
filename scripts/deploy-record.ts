/**
 * Writes contracts/deployments/<chain>.json from Forge's broadcast records of the Tier 2 and $CLBR
 * deploys: contract addresses, blocks, creation transactions, the commit, the timelock delay and
 * the number of markets listed. Public data only. Test chains only (a mainnet record is written by
 * the owner's own deploy run). Check it with scripts/check-deploy.ts.
 *
 *   bun scripts/deploy-record.ts 46630
 */
import { ELYSIUM_MAINNET } from "../src/config/elysium-mainnet.ts";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { networkFor } from "../src/config/networks.ts";
import { readRun, created } from "./deployed-env.ts";
import { createPublicClient, http, parseAbi, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { readdirSync } from "node:fs";
import { clubOracleAbi, perpEngineAbi } from "../src/chain/abi.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { TEST_MARKETS, LEGACY_TEST_MARKET } from "../src/markets/test-markets.ts";
import { addressTable, withTable } from "./address-table.ts";
import { TEST_ONLY_NETWORKS } from "../src/config/test-networks.ts";

const ROOT = join(import.meta.dir, "..");
/** Forge's run timestamp: seconds or milliseconds depending on the version */
const toIso = (t: number | undefined) => new Date(t == null ? Date.now() : t > 1e12 ? t : t * 1000).toISOString().replace(/\.\d+Z$/, "Z");

type FullRun = { transactions: { transactionType: string; contractName?: string; contractAddress?: string; hash?: string; function?: string | null }[]; receipts: { blockNumber: string }[]; timestamp?: number };

export function buildRecord(chainId: number, tier2: FullRun, token: FullRun, commitFull: string, marketsJson: { clubs: string[] }, delaySeconds: number, minPostIntervalSeconds = 600, minUnlockedGapSeconds = 3600, testMarkets?: readonly string[]) {
  const need = (run: FullRun, name: string, nth = 0) => {
    const t = run.transactions.filter((x) => x.transactionType === "CREATE" && x.contractName === name)[nth];
    if (!t?.contractAddress) throw new Error(`no ${name} in the broadcast record`);
    return t;
  };
  const blocks = (r: FullRun) => {
    const b = r.receipts.map((x) => Number(BigInt(x.blockNumber)));
    return [Math.min(...b), Math.max(...b)];
  };
  const listings = tier2.transactions.filter((t) => t.function?.startsWith("listMarket")).length;
  const testOnly = networkFor(chainId).mainnet ? [] : [...(testMarkets ?? TEST_MARKETS)];
  const tx = (r: FullRun, n: string) => need(r, n).hash;
  const engineImpl = need(tier2, "PerpEngine");
  return {
    chainId,
    network: "test-only Orbit testnet (docs/TESTNET.md); not mainnet",
    status: "testnet only; mainnet (Elysium 99901) not deployed",
    commit: commitFull.slice(0, 7),
    commitFull,
    deployedAt: toIso(token.timestamp ?? tier2.timestamp),
    timelockDelaySeconds: delaySeconds,
    minPostIntervalSeconds,
    minUnlockedGapSeconds,
    contracts: {
      usdc: created(tier2 as never, "TestnetUSDC")!,
      clubOracle: need(tier2, "ClubOracle").contractAddress!,
      perpEngine: need(tier2, "ERC1967Proxy").contractAddress!,
      perpEngineImplementation: engineImpl.contractAddress!,
      liquidityPool: need(tier2, "LiquidityPool").contractAddress!,
      timelock: need(tier2, "TimelockController").contractAddress!,
      clbrToken: need(token, "CLBRToken").contractAddress!,
      clbrStaking: need(token, "CLBRStaking").contractAddress!,
      buybackBurn: need(token, "BuybackBurn").contractAddress!,
      feeRouter: need(token, "FeeRouter").contractAddress!,
      promotionVotes: need(token, "PromotionVotes").contractAddress!,
      fanLeagues: need(token, "FanLeagues").contractAddress!,
    },
    usdcIsTestToken: true,
    blocks: { tier2: blocks(tier2), clbrSuite: blocks(token), indexFrom: blocks(tier2)[0] },
    creationTxs: {
      clubOracle: tx(tier2, "ClubOracle"),
      perpEngine: tx(tier2, "ERC1967Proxy"),
      perpEngineImplementation: engineImpl.hash,
      timelock: tx(tier2, "TimelockController"),
      clbrToken: tx(token, "CLBRToken"),
      clbrStaking: tx(token, "CLBRStaking"),
      fanLeagues: tx(token, "FanLeagues"),
    },
    marketsListed: listings || marketsJson.clubs.length + testOnly.length,
    markets: { fromMarketsJson: marketsJson.clubs.length, testOnly },
    ownerApprovedChanges: "SPEC_NOTES N-091 to N-111 (match locks, oracle post limits, second-key service, Low fixes, one sender per wallet, lock gap setting, locks fail closed, LP window held through the lock, staking owner = timelock)",
    timelockCalls: "setStaking and setParams (fee recipient = FeeRouter) scheduled and executed with scripts/timelock-wire.ts",
    sourceVerified: false as boolean | string,
    check: `bun scripts/check-deploy.ts contracts/deployments/${chainId}.json`,
  };
}


type RunWithLogs = { transactions: { transactionType: string; contractName?: string; contractAddress?: string }[]; receipts: { logs?: { address: string; topics: string[] }[] }[] };
const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)"));

/**
 * The PositionLock of a run and the position it holds (N-134): the lock's address from the run, the
 * position id from the NFT Transfer to the lock in the run's receipts, the manager and fee recipient
 * read from the lock itself. Undefined when the run made no PositionLock.
 */
export async function positionLockFromRun(pub: { readContract: (a: never) => Promise<unknown> }, run: RunWithLogs, note?: string) {
  const t = run.transactions.find((x) => x.transactionType === "CREATE" && x.contractName === "PositionLock");
  if (!t?.contractAddress) return undefined;
  const lock = getAddress(t.contractAddress);
  const lockAbi = parseAbi(["function positionManager() view returns (address)", "function feeRecipient() view returns (address)"]);
  const positionManager = getAddress((await pub.readContract({ address: lock, abi: lockAbi, functionName: "positionManager" } as never)) as string);
  const feeRecipient = getAddress((await pub.readContract({ address: lock, abi: lockAbi, functionName: "feeRecipient" } as never)) as string);
  const log = run.receipts.flatMap((r) => r.logs ?? []).find((l) => getAddress(l.address) === positionManager && l.topics[0] === TRANSFER && l.topics.length === 4 && BigInt(l.topics[2]!) === BigInt(lock));
  if (!log) throw new Error("no position NFT transfer to PositionLock in the run");
  return { address: lock, positionManager, positionId: BigInt(log.topics[3]!).toString(), feeRecipient, ...(note ? { note } : {}) };
}

/** compiler settings of the build the deploy used, from a contract's metadata (N-111) */
export function compilerSettings(outDir: string) {
  const m = JSON.parse(readFileSync(join(outDir, "ClubOracle.sol", "ClubOracle.json"), "utf8")).metadata as { compiler: { version: string }; settings: { optimizer: { enabled: boolean; runs: number }; evmVersion: string; viaIR?: boolean; remappings: string[] } };
  return { solc: m.compiler.version, optimizer: m.settings.optimizer.enabled, optimizerRuns: m.settings.optimizer.runs, evmVersion: m.settings.evmVersion, viaIR: m.settings.viaIR ?? false, remappings: m.settings.remappings, autoDetectRemappings: false };
}

export interface RoleHolder { role: string; contract: string; read: string; holder: string; label: string }

/** a getter role: the contract's own view returns the holder */
export const GETTER_ROLES: [role: string, contract: string, getter: string][] = [
  ["PerpEngine owner (upgrades, markets, parameters)", "perpEngine", "owner"],
  ["CLBRStaking owner (fee tiers)", "clbrStaking", "owner"],
  ["PromotionVotes owner (opens votes)", "promotionVotes", "owner"],
  ["oracle signer A", "clubOracle", "signerA"],
  ["oracle signer B", "clubOracle", "signerB"],
  ["pool window keeper", "liquidityPool", "windowKeeper"],
  ["buy-and-burn keeper", "buybackBurn", "keeper"],
  ["buy-and-burn swap router", "buybackBurn", "router"],
  ["fee share: operations and insurance", "feeRouter", "operationsAndInsurance"],
  ["fee share: treasury", "feeRouter", "treasury"],
];

/**
 * Every role holder the contracts expose, read from the chain (public addresses). Labelled only by
 * kind: the TimelockController, another contract, or a key (no wallet names, no other wallets).
 */
export async function readRoles(pub: { readContract: (a: never) => Promise<unknown>; getCode: (a: { address: Address }) => Promise<Hex | undefined> }, contracts: Record<string, string>, proposer?: string): Promise<RoleHolder[]> {
  const kinds = new Map<string, string>();
  const kindOf = async (a: string) => {
    if (a.toLowerCase() === contracts.timelock!.toLowerCase()) return "TimelockController";
    if (!kinds.has(a)) kinds.set(a, ((await pub.getCode({ address: a as Address })) ?? "0x").length > 2 ? "contract" : "key (EOA)");
    return kinds.get(a)!;
  };
  const labelOf = kindOf;
  const out: RoleHolder[] = [];
  for (const [role, contract, getter] of GETTER_ROLES) {
    const holder = getAddress((await pub.readContract({ address: contracts[contract] as Address, abi: parseAbi([`function ${getter}() view returns (address)`]), functionName: getter } as never)) as string);
    out.push({ role, contract, read: `${getter}()`, holder, label: await labelOf(holder) });
  }
  const tl = contracts.timelock as Address;
  const has = (r: Hex, a: string) => pub.readContract({ address: tl, abi: parseAbi(["function hasRole(bytes32,address) view returns (bool)"]), functionName: "hasRole", args: [r, a as Address] } as never) as Promise<boolean>;
  const ADMIN = ("0x" + "00".repeat(32)) as Hex;
  if (await has(ADMIN, tl)) out.push({ role: "timelock admin", contract: "timelock", read: "hasRole(DEFAULT_ADMIN_ROLE)", holder: getAddress(tl), label: "TimelockController" });
  if (proposer) {
    for (const [role, r] of [["timelock proposer", keccak256(toHex("PROPOSER_ROLE"))], ["timelock executor", keccak256(toHex("EXECUTOR_ROLE"))], ["timelock canceller", keccak256(toHex("CANCELLER_ROLE"))]] as const)
      if (await has(r, proposer)) out.push({ role, contract: "timelock", read: `hasRole(${role.split(" ")[1]!.toUpperCase()}_ROLE)`, holder: getAddress(proposer), label: await labelOf(proposer) });
  }
  return out;
}

export function localWallets(root: string): Record<string, string> {
  const dir = join(root, ".wallets");
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".addr")).map((f) => [f.slice(0, -5), readFileSync(join(dir, f), "utf8").trim()]).filter(([, a]) => /^0x[0-9a-fA-F]{40}$/.test(a!)));
}

if (import.meta.main) {
  const chainId = Number(process.argv[2] ?? 46630);
  const c = join(ROOT, "contracts");
  // mainnet (99901): the one launch run, DeployLaunch, holds both the Tier 2 and the $CLBR contracts (as in
  // scripts/rehearse-mainnet.ts); the delay is the 48 hours the launch refuses to change
  const mainnet = chainId === 99901;
  if (networkFor(chainId).mainnet && !mainnet) throw new Error("test chains and Elysium mainnet only");
  const tier2 = readRun(c, mainnet ? "DeployLaunch.s.sol" : "DeployTier2.s.sol", chainId) as FullRun | undefined;
  const token = mainnet ? tier2 : (readRun(c, "DeployToken.s.sol", chainId) as FullRun | undefined);
  if (!tier2 || !token) throw new Error(mainnet ? "no DeployLaunch broadcast record for 99901" : "both broadcast records are needed (Tier 2 and $CLBR)");
  const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: ROOT }).stdout.toString().trim();
  const delay = mainnet ? 172_800 : Number(process.env.TIMELOCK_DELAY_SECONDS ?? 0);
  const markets = JSON.parse(readFileSync(join(c, "script", "markets.json"), "utf8"));
  // the post interval is read back from the deployed ClubOracle (N-105)
  const draft = buildRecord(chainId, tier2, token, commit, markets, delay);
  // this chain's own RPC first: ELYSIUM_RPC_URL in .env may point at another chain
  const rpc = mainnet ? process.env.ELYSIUM_MAINNET_RPC_URL || ELYSIUM_MAINNET.publicRpc : networkFor(chainId).rpcUrl || process.env.ELYSIUM_RPC_URL;
  if (!rpc) throw new Error("no RPC URL for this chain");
  const pub = createPublicClient({ transport: http(rpc) });
  if ((await pub.getChainId()) !== chainId) throw new Error(`the RPC is not chain ${chainId}`);
  const interval = Number(await pub.readContract({ address: draft.contracts.clubOracle as Address, abi: clubOracleAbi, functionName: "MIN_POST_INTERVAL" }));
  // the lock gap too (N-109; a constant of 1 hour before, read the same way)
  const gap = Number(await pub.readContract({ address: draft.contracts.clubOracle as Address, abi: clubOracleAbi, functionName: "MIN_UNLOCKED_GAP" }));
  // the e2e markets this deployment lists: test:e2e-1..50 (N-109), or the single test:e2e before
  const listed = async (c: string) => ((await pub.readContract({ address: draft.contracts.perpEngine as Address, abi: perpEngineAbi, functionName: "markets", args: [onchainClubId(c)] })) as readonly unknown[])[0] as boolean;
  const tests = (await listed(TEST_MARKETS[0]!)) ? (await Promise.all(TEST_MARKETS.map(async (c) => ((await listed(c)) ? c : undefined)))).filter((c): c is string => !!c) : [LEGACY_TEST_MARKET];
  const base = buildRecord(chainId, tier2, token, commit, markets, delay, interval, gap, tests);
  // the proposer is not readable from the timelock (no role enumeration): its public address from .wallets, checked with hasRole
  // on mainnet the proposer is the owner's Rabby wallet: its public address from contracts/.env
  const roles = await readRoles(pub as never, base.contracts, mainnet ? process.env.TIMELOCK_PROPOSER : localWallets(ROOT)["clubora-timelock-proposer"]);
  if (mainnet) {
    Object.assign(base.contracts, { usdc: ELYSIUM_MAINNET.usdc });
    Object.assign(base, { network: "Elysium mainnet", status: "mainnet", usdcIsTestToken: false, timelockCalls: "none: DeployLaunch wires everything, then hands ownership to the timelock (N-130)" });
  }
  const prev = existsSync(join(c, "deployments", `${chainId}.json`)) ? JSON.parse(readFileSync(join(c, "deployments", `${chainId}.json`), "utf8")) : undefined;
  // a Sourcify result written by scripts/verify-sourcify.ts for these same addresses is kept
  const verified = prev?.contracts?.clubOracle === base.contracts.clubOracle ? prev.sourceVerified : false;
  // the pool position lock (N-134): from the launch run on mainnet; on a test chain the lock demo's entry is kept
  const positionLock = mainnet ? await positionLockFromRun(pub as never, tier2 as never) : prev?.positionLock;
  const rec = { ...base, compiler: compilerSettings(join(c, "out")), roles, sourceVerified: verified, ...(positionLock ? { positionLock } : {}) };
  const out = join(c, "deployments", `${chainId}.json`);
  if (existsSync(out)) writeFileSync(`${out}.prev`, readFileSync(out));
  writeFileSync(out, JSON.stringify(rec, null, 2) + "\n");
  // the linked contract table in docs/TESTNET.md (test chains only; N-114)
  if (chainId in TEST_ONLY_NETWORKS) {
    const doc = join(ROOT, "docs", "TESTNET.md");
    writeFileSync(doc, withTable(readFileSync(doc, "utf8"), chainId, addressTable(chainId, rec)));
  }
  console.log(`wrote contracts/deployments/${chainId}.json (commit ${rec.commit}, ${rec.marketsListed} markets, post interval ${interval} s, lock gap ${gap} s, ${tests.length} e2e market(s))`);
}
