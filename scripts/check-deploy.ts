/**
 * Read-only check of what is live against a deployment record (playbook 03 §3.2 step 5): bytecode
 * against the local build (immutables masked), the proxy's implementation, every wiring between
 * the contracts, the timelock's delay and roles, the oracle signers and window keeper, and every
 * market listed. PASS or FAIL per line; exit 1 on any FAIL. Never signs or sends.
 *
 *   cd contracts && forge build && cd ..
 *   bun scripts/check-deploy.ts contracts/deployments/46630.json [--rpc <url>]
 *
 * Expected keyed roles come from .wallets/*.addr (local, never committed). Since N-111 the record
 * also holds every role holder as read from the chain (public addresses) and the compiler settings;
 * both are checked here. The RPC URL is never printed.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, parseAbi, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { onchainClubId } from "../src/markets/catalog.ts";
import { networkFor } from "../src/config/networks.ts";
import { LEGACY_TEST_MARKET } from "../src/markets/test-markets.ts";
import { compilerSettings } from "./deploy-record.ts";

export interface DeployRecord {
  chainId: number;
  network: string;
  commit: string;
  timelockDelaySeconds: number;
  /** ClubOracle.MIN_POST_INTERVAL (N-105); absent in records before it was a deploy setting = 600 */
  minPostIntervalSeconds?: number;
  /** ClubOracle.MIN_UNLOCKED_GAP (N-109); absent in records before it was a deploy setting = 3600 */
  minUnlockedGapSeconds?: number;
  /** false when USDC is the chain's own token (mainnet); its code is then only checked to exist */
  usdcIsTestToken?: boolean;
  /** contracts deployed from an earlier source version (not compared with the local build) */
  legacyCode?: (keyof DeployRecord["contracts"])[];
  legacyNote?: string;
  /** the tag the deployment was built and verified from, when later source changes touch only the metadata hash
   *  (for example the SPDX headers): check-deploy then accepts identical executable code with that tag's metadata */
  sourceTag?: string;
  sourceNote?: string;
  /** the e2e markets listed on a test chain */
  markets?: { testOnly?: string[] };
  contracts: {
    usdc: Address;
    clubOracle: Address;
    perpEngine: Address;
    perpEngineImplementation: Address;
    liquidityPool: Address;
    timelock: Address;
    clbrToken: Address;
    clbrStaking: Address;
    buybackBurn: Address;
    feeRouter: Address;
    promotionVotes: Address;
    fanLeagues: Address;
  };
  marketsListed: number;
  [k: string]: unknown;
}

/** contract key → artifact in contracts/out */
export const ARTIFACTS: Record<keyof DeployRecord["contracts"], string> = {
  usdc: "DeployTier2.s.sol/TestnetUSDC.json",
  clubOracle: "ClubOracle.sol/ClubOracle.json",
  perpEngine: "ERC1967Proxy.sol/ERC1967Proxy.json",
  perpEngineImplementation: "PerpEngine.sol/PerpEngine.json",
  liquidityPool: "LiquidityPool.sol/LiquidityPool.json",
  timelock: "TimelockController.sol/TimelockController.json",
  clbrToken: "CLBRToken.sol/CLBRToken.json",
  clbrStaking: "CLBRStaking.sol/CLBRStaking.json",
  buybackBurn: "BuybackBurn.sol/BuybackBurn.json",
  feeRouter: "FeeRouter.sol/FeeRouter.json",
  promotionVotes: "PromotionVotes.sol/PromotionVotes.json",
  fanLeagues: "FanLeagues.sol/FanLeagues.json",
};

export interface Artifact {
  object: Hex;
  immutableReferences: Record<string, { start: number; length: number }[]>;
}

/** Zeroes the immutable slots (byte ranges from the build) so constructor values do not differ. */
export function maskImmutables(code: Hex, refs: Artifact["immutableReferences"]): string {
  const b = code.slice(2).toLowerCase().split("");
  for (const list of Object.values(refs)) for (const r of list) for (let i = r.start * 2; i < (r.start + r.length) * 2 && i < b.length; i++) b[i] = "0";
  return b.join("");
}

export function sameCode(live: Hex | undefined, a: Artifact): boolean {
  if (!live || live === "0x") return false;
  return maskImmutables(live, a.immutableReferences) === maskImmutables(a.object, a.immutableReferences);
}

/** Splits off the CBOR metadata solc appends to runtime code (its byte length is in the last 2 bytes). */
export function splitMetadata(hex: string): { code: string; meta: string } {
  const h = hex.replace(/^0x/, "").toLowerCase();
  if (h.length < 4) return { code: h, meta: "" };
  const n = parseInt(h.slice(-4), 16) * 2 + 4;
  if (!Number.isFinite(n) || n > h.length) return { code: h, meta: "" };
  return { code: h.slice(0, -n), meta: h.slice(-n) };
}

/** "same": identical (immutables masked); "metadata": identical executable code, only the metadata hash differs
 *  (for example a source comment such as the SPDX header changed); "differs": anything else. */
export function codeMatch(live: Hex | undefined, a: Artifact): "same" | "metadata" | "differs" {
  if (!live || live === "0x") return "differs";
  if (sameCode(live, a)) return "same";
  const l = splitMetadata(maskImmutables(live, a.immutableReferences));
  const b = splitMetadata(maskImmutables(a.object, a.immutableReferences));
  return l.meta && b.meta && l.code === b.code ? "metadata" : "differs";
}

const abi = parseAbi([
  "function usdc() view returns (address)",
  "function oracle() view returns (address)",
  "function pool() view returns (address)",
  "function engine() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function staking() view returns (address)",
  "function owner() view returns (address)",
  "function windowKeeper() view returns (address)",
  "function signerA() view returns (address)",
  "function signerB() view returns (address)",
  "function clbr() view returns (address)",
  "function router() view returns (address)",
  "function keeper() view returns (address)",
  "function operationsAndInsurance() view returns (address)",
  "function treasury() view returns (address)",
  "function buybackAndBurn() view returns (address)",
  "function getMinDelay() view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function PROPOSER_ROLE() view returns (bytes32)",
  "function EXECUTOR_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function MAX_MOVE_PCT() view returns (uint256)",
  "function MIN_POST_INTERVAL() view returns (uint256)",
  "function MIN_UNLOCKED_GAP() view returns (uint256)",
  "function MAX_LOCK() view returns (uint256)",
  "function STAKE_LOCK() view returns (uint256)",
  "function MAX_TRACKED_WINDOWS() view returns (uint256)",
  "function MIN_NAV_PER_SHARE_INV() view returns (uint256)",
  "function maintenanceBps() view returns (uint256)",
  "function EXPOSURE_FLOOR_BPS() view returns (uint256)",
  "function trackedWindows() view returns (uint256)",
  "function depositNav() view returns (uint256)",
  "function nav() view returns (uint256)",
  "function positionManager() view returns (address)",
  "function ownerOf(uint256) view returns (address)",
  "function markets(bytes32) view returns (bool listed, bytes32 sport, uint256, uint256, uint256, uint256, int256, int256, int256, uint64)",
]);

export interface Reader {
  chainId(): Promise<number>;
  code(a: Address): Promise<Hex | undefined>;
  slot(a: Address, s: Hex): Promise<Hex | undefined>;
  read(a: Address, fn: string, args?: unknown[]): Promise<unknown>;
}

/** the pool position lock (N-134): on mainnet the real Uniswap v4 position, on 46630 a test position NFT */
export interface PositionLockRecord {
  address: Address;
  positionManager: Address;
  positionId: string;
  feeRecipient: Address;
  note?: string;
}

export interface CheckInput {
  record: DeployRecord;
  /** PositionLock's deployed code from contracts/out (needed when the record has a positionLock) */
  lockArtifact?: Artifact;
  reader: Reader;
  artifacts: Record<keyof DeployRecord["contracts"], Artifact>;
  markets: string[];
  expected: { signerA?: Address; signerB?: Address; windowKeeper?: Address; proposer?: Address };
  /** the local build's compiler settings, compared with the record's (N-111) */
  compiler?: Record<string, unknown>;
}

export interface Line {
  ok: boolean | null; // null: not checked (reason in detail)
  what: string;
  detail: string;
}

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
const eq = (a: unknown, b: string) => typeof a === "string" && getAddress(a) === getAddress(b);

export async function checkDeploy(i: CheckInput): Promise<Line[]> {
  const out: Line[] = [];
  const add = (ok: boolean | null, what: string, detail = "") => out.push({ ok, what, detail });
  const c = i.record.contracts;
  const r = i.reader;
  const attempt = async <T>(f: () => Promise<T>): Promise<T | Error> => {
    try {
      return await f();
    } catch (e) {
      return e as Error;
    }
  };

  const chain = await r.chainId();
  add(chain === i.record.chainId, "chain", `RPC serves ${chain}, record says ${i.record.chainId}`);
  if (chain !== i.record.chainId) return out;

  // code against the local build
  for (const [k, file] of Object.entries(ARTIFACTS) as [keyof DeployRecord["contracts"], string][]) {
    const live = await r.code(c[k]);
    if (k === "usdc" && i.record.usdcIsTestToken === false) {
      // the chain's own USDC, not a contract of ours: it must exist
      add(!!live && live !== "0x", "code usdc", `${c[k]}: the chain's USDC (not built here)${!live || live === "0x" ? " (no code)" : ""}`);
      continue;
    }
    if (i.record.legacyCode?.includes(k)) {
      add(null, `code ${k}`, `deployed from an earlier version of the source (${i.record.legacyNote ?? "see the record"})`);
      continue;
    }
    const m = codeMatch(live, i.artifacts[k]);
    if (m === "metadata" && i.record.sourceTag) {
      // the executable code is the local build's; only the metadata hash differs, from the tagged source it was built from
      add(true, `code ${k}`, `${c[k]} vs out/${file}: executable code identical; metadata from ${i.record.sourceTag} (${i.record.sourceNote ?? "see the record"})`);
      continue;
    }
    add(m === "same", `code ${k}`, `${c[k]} vs out/${file}${!live || live === "0x" ? " (no code)" : m === "metadata" ? " (only the metadata differs; the record names no source tag)" : ""}`);
  }
  const impl = await r.slot(c.perpEngine, IMPL_SLOT);
  const implAddr = impl ? (`0x${impl.slice(-40)}` as Address) : undefined;
  add(!!implAddr && eq(implAddr, c.perpEngineImplementation), "proxy implementation", `EIP-1967 slot → ${implAddr ?? "?"}`);

  // wiring
  const wires: [string, Address, string, string][] = [
    ["engine.usdc", c.perpEngine, "usdc", c.usdc],
    ["engine.oracle", c.perpEngine, "oracle", c.clubOracle],
    ["engine.pool", c.perpEngine, "pool", c.liquidityPool],
    ["engine.feeRecipient = FeeRouter", c.perpEngine, "feeRecipient", c.feeRouter],
    ["engine.staking = CLBRStaking", c.perpEngine, "staking", c.clbrStaking],
    ["engine.owner = Timelock", c.perpEngine, "owner", c.timelock],
    ["pool.usdc", c.liquidityPool, "usdc", c.usdc],
    ["pool.engine", c.liquidityPool, "engine", c.perpEngine],
    ["pool.oracle", c.liquidityPool, "oracle", c.clubOracle],
    ["staking.clbr", c.clbrStaking, "clbr", c.clbrToken],
    ["staking.usdc", c.clbrStaking, "usdc", c.usdc],
    ["feeRouter.usdc", c.feeRouter, "usdc", c.usdc],
    ["feeRouter.staking", c.feeRouter, "staking", c.clbrStaking],
    ["feeRouter.buybackAndBurn", c.feeRouter, "buybackAndBurn", c.buybackBurn],
    ["buyback.usdc", c.buybackBurn, "usdc", c.usdc],
    ["buyback.clbr", c.buybackBurn, "clbr", c.clbrToken],
    ["promotionVotes.staking", c.promotionVotes, "staking", c.clbrStaking],
    ["fanLeagues.staking", c.fanLeagues, "staking", c.clbrStaking],
  ];
  for (const [what, at, fn, want] of wires) {
    const v = await attempt(() => r.read(at, fn));
    add(eq(v, want), what, v instanceof Error ? v.message.split("\n")[0]! : `${v}`);
  }

  // timelock: delay, proposer and executor, no admin outside the timelock itself
  const delay = await attempt(() => r.read(c.timelock, "getMinDelay"));
  add(typeof delay === "bigint" && Number(delay) === i.record.timelockDelaySeconds, "timelock delay", `${delay instanceof Error ? delay.message : delay} s (record ${i.record.timelockDelaySeconds}; mainnet must be 172800)`);
  if (networkFor(i.record.chainId).mainnet) add(i.record.timelockDelaySeconds === 172_800, "mainnet timelock 48 hours", `${i.record.timelockDelaySeconds} s`);
  const adminRole = (await r.read(c.timelock, "DEFAULT_ADMIN_ROLE")) as Hex;
  add((await r.read(c.timelock, "hasRole", [adminRole, c.timelock])) === true, "timelock administers itself", "");
  if (i.expected.proposer) {
    const pr = (await r.read(c.timelock, "PROPOSER_ROLE")) as Hex;
    const ex = (await r.read(c.timelock, "EXECUTOR_ROLE")) as Hex;
    add((await r.read(c.timelock, "hasRole", [pr, i.expected.proposer])) === true, "timelock proposer", "clubora-timelock-proposer");
    add((await r.read(c.timelock, "hasRole", [ex, i.expected.proposer])) === true, "timelock executor", "clubora-timelock-proposer");
    add((await r.read(c.timelock, "hasRole", [adminRole, i.expected.proposer])) === false, "proposer is not timelock admin", "");
  } else add(null, "timelock proposer", "not checked: .wallets/clubora-timelock-proposer.addr not on this machine");

  // keyed roles set in the contracts
  for (const [what, at, fn, want, name] of [
    ["oracle signer A", c.clubOracle, "signerA", i.expected.signerA, "clubora-signer-a"],
    ["oracle signer B", c.clubOracle, "signerB", i.expected.signerB, "clubora-signer-b"],
    ["pool window keeper", c.liquidityPool, "windowKeeper", i.expected.windowKeeper, "clubora-window-keeper"],
  ] as const) {
    if (!want) {
      add(null, what, `not checked: .wallets/${name}.addr not on this machine`);
      continue;
    }
    add(eq(await r.read(at, fn), want), what, name);
  }

  // CLBRStaking (fee tiers) and PromotionVotes are owned by the engine's timelock (N-111, audit L-12)
  const owners = await attempt(async () => [await r.read(c.clbrStaking, "owner"), await r.read(c.promotionVotes, "owner")] as string[]);
  add(Array.isArray(owners) && owners.every((o) => eq(o, c.timelock)), "staking and votes owner = Timelock", Array.isArray(owners) ? owners.join(", ") : owners.message.split("\n")[0]!);

  // every role holder written in the record (N-111) is the one on chain
  const roles = (i.record.roles ?? []) as { role: string; contract: string; read: string; holder: string }[];
  if (roles.length) {
    const wrong: string[] = [];
    for (const x of roles) {
      const at = (c as Record<string, Address>)[x.contract]!;
      const m = /^hasRole\((\w+)_ROLE\)$/.exec(x.read);
      const ok = m
        ? (await r.read(at, "hasRole", [m[1] === "DEFAULT_ADMIN" ? (("0x" + "00".repeat(32)) as Hex) : keccak256(toHex(`${m[1]}_ROLE`)), x.holder])) === true
        : eq(await r.read(at, x.read.replace("()", "")), x.holder);
      if (!ok) wrong.push(x.role);
    }
    add(!wrong.length, "role holders as recorded", wrong.length ? `differ: ${wrong.join(", ")}` : `${roles.length} of ${roles.length}`);
  } else add(null, "role holders as recorded", "the record has no roles (written before N-111)");
  if (i.compiler && i.record.compiler) {
    const a = i.record.compiler as Record<string, unknown>;
    const b = i.compiler;
    const keys = ["solc", "optimizer", "optimizerRuns", "evmVersion", "viaIR"];
    add(keys.every((k) => a[k] === b[k]), "compiler settings", keys.map((k) => `${k} ${String(a[k])}${a[k] === b[k] ? "" : ` (local build ${String(b[k])})`}`).join(", "));
  }

  // owner-approved limits (N-091, N-092, N-095): constants in the code, read back as a check
  const lim = await attempt(async () => [await r.read(c.clubOracle, "MAX_MOVE_PCT"), await r.read(c.clubOracle, "MIN_POST_INTERVAL"), await r.read(c.clubOracle, "MAX_LOCK"), await r.read(c.clbrStaking, "STAKE_LOCK")] as bigint[]);
  add(
    Array.isArray(lim) && lim[0] === 15n && lim[1] === BigInt(i.record.minPostIntervalSeconds ?? 600) && lim[2] === 6n * 86_400n && lim[3] === 7n * 86_400n,
    "oracle and staking limits",
    Array.isArray(lim) ? `move ±${lim[0]}% per post, ${lim[1]} s between posts (record ${i.record.minPostIntervalSeconds ?? 600}; mainnet must be 600), match lock ≤ ${Number(lim[2]) / 86_400} days, stake lock ${Number(lim[3]) / 86_400} days` : lim.message.split("\n")[0]!,
  );
  if (networkFor(i.record.chainId).mainnet) add(Array.isArray(lim) && lim[1] === 600n && i.record.minPostIntervalSeconds === 600, "mainnet post interval 10 minutes", `${Array.isArray(lim) ? lim[1] : "?"} s`);
  // the gap between two locks of a club (N-109): a deploy setting, exactly 1 hour on mainnet
  const gap = await attempt(async () => (await r.read(c.clubOracle, "MIN_UNLOCKED_GAP")) as bigint);
  const wantGap = BigInt(i.record.minUnlockedGapSeconds ?? 3600);
  add(typeof gap === "bigint" && gap === wantGap, "lock gap", typeof gap === "bigint" ? `${gap} s between two locks of a club (record ${wantGap}; mainnet must be 3600)` : gap.message.split("\n")[0]!);
  if (networkFor(i.record.chainId).mainnet) add(gap === 3600n && i.record.minUnlockedGapSeconds === 3600, "mainnet lock gap 1 hour", `${typeof gap === "bigint" ? gap : "?"} s`);

  // the LP window list is bounded (N-114): a withdrawal never scans more than 128 windows
  const tracked = await attempt(async () => [await r.read(c.liquidityPool, "MAX_TRACKED_WINDOWS"), await r.read(c.liquidityPool, "trackedWindows")] as bigint[]);
  add(Array.isArray(tracked) && tracked[0] === 128n && tracked[1]! <= 128n, "LP window list bound", Array.isArray(tracked) ? `at most ${tracked[0]} tracked windows (${tracked[1]} now)` : `not readable (deployed before N-114?): ${tracked.message.split("\n")[0]}`);

  // deposits refused below a share price floor (N-115)
  const floor = await attempt(async () => (await r.read(c.liquidityPool, "MIN_NAV_PER_SHARE_INV")) as bigint);
  add(floor === 1_000_000_000_000n, "LP deposit floor", typeof floor === "bigint" ? `deposits refused below 1/${floor} USDC unit per share` : `not readable (deployed before N-115?): ${floor.message.split("\n")[0]}`);

  // deposits priced at the marked value and refused while a result is public but not priced (N-133)
  const dn = await attempt(async () => [(await r.read(c.liquidityPool, "depositNav")) as bigint, (await r.read(c.liquidityPool, "nav")) as bigint]);
  add(Array.isArray(dn) && dn[0]! >= dn[1]!, "LP deposits at the marked value", Array.isArray(dn) ? `depositNav ${dn[0]} >= nav ${dn[1]} (N-133)` : `not readable (deployed before N-133?): ${dn.message.split("\n")[0]}`);

  // maintenance margin at least the oracle's largest move per post, so one post leaves no bad debt;
  // below it the pool refuses deposits (N-135, review I-41)
  const mm = await attempt(async () => [(await r.read(c.perpEngine, "maintenanceBps")) as bigint, (await r.read(c.clubOracle, "MAX_MOVE_PCT")) as bigint]);
  add(Array.isArray(mm) && mm[0]! >= mm[1]! * 100n, "maintenance margin", Array.isArray(mm) ? `${mm[0]} bps (at least the oracle's ${mm[1]}% move per post = ${mm[1]! * 100n} bps; N-135)` : `not readable: ${mm.message.split("\n")[0]}`);
  // locked exposure under 0.1% of the pool's cash holds nothing (N-135, review I-41)
  const ef = await attempt(async () => (await r.read(c.liquidityPool, "EXPOSURE_FLOOR_BPS")) as bigint);
  add(ef === 10n, "LP exposure floor", typeof ef === "bigint" ? `${ef} bps of the pool's cash (must be 10; N-135)` : `not readable (deployed before N-135?): ${ef.message.split("\n")[0]}`);

  // the pool position held for good by PositionLock (N-134)
  const lock = (i.record as { positionLock?: PositionLockRecord }).positionLock;
  if (lock) {
    const live = await r.code(lock.address);
    add(!!i.lockArtifact && codeMatch(live, i.lockArtifact) !== "differs" && !!live && live !== "0x", "code positionLock", `${lock.address} vs out/PositionLock.sol/PositionLock.json`);
    const owner = await attempt(() => r.read(lock.positionManager, "ownerOf", [BigInt(lock.positionId)]));
    add(eq(owner, lock.address), "pool position held by PositionLock", `position ${lock.positionId} on ${lock.positionManager}: owner ${owner instanceof Error ? owner.message.split("\n")[0] : owner}${lock.note ? ` (${lock.note})` : ""}`);
    add(eq(await attempt(() => r.read(lock.address, "positionManager")), lock.positionManager) && eq(await attempt(() => r.read(lock.address, "feeRecipient")), lock.feeRecipient), "PositionLock wiring", `fees to ${lock.feeRecipient}`);
  }

  // markets (test chains also list the e2e test market)
  let listed = 0;
  const unlisted: string[] = [];
  for (const m of i.markets) {
    const v = (await r.read(c.perpEngine, "markets", [onchainClubId(m)])) as readonly [boolean, ...unknown[]];
    if (v[0]) listed++;
    else unlisted.push(m);
  }
  add(listed === i.markets.length && listed === i.record.marketsListed, "markets listed", `${listed} of ${i.markets.length} (record ${i.record.marketsListed})${unlisted.length ? `; not listed: ${unlisted.slice(0, 5).join(", ")}` : ""}`);
  return out;
}

export function loadArtifacts(outDir: string): Record<keyof DeployRecord["contracts"], Artifact> {
  const res = {} as Record<keyof DeployRecord["contracts"], Artifact>;
  for (const [k, file] of Object.entries(ARTIFACTS) as [keyof DeployRecord["contracts"], string][]) {
    const j = JSON.parse(readFileSync(join(outDir, file), "utf8"));
    res[k] = { object: j.deployedBytecode.object, immutableReferences: j.deployedBytecode.immutableReferences ?? {} };
  }
  return res;
}

/** PositionLock's deployed code, when the build has it (N-134) */
export function loadLockArtifact(outDir: string): Artifact | undefined {
  const f = join(outDir, "PositionLock.sol", "PositionLock.json");
  if (!existsSync(f)) return undefined;
  const j = JSON.parse(readFileSync(f, "utf8"));
  return { object: j.deployedBytecode.object, immutableReferences: j.deployedBytecode.immutableReferences ?? {} };
}

export function viemReader(rpc: string): Reader {
  const c = createPublicClient({ transport: http(rpc, { batch: { batchSize: 50 } }) });
  return {
    chainId: () => c.getChainId(),
    code: (address) => c.getCode({ address }),
    slot: (address, slot) => c.getStorageAt({ address, slot }),
    read: (address, functionName, args) => c.readContract({ address, abi, functionName: functionName as never, args: args as never }),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.find((a, n) => !a.startsWith("--") && args[n - 1] !== "--rpc");
  if (!file) {
    console.error("usage: bun scripts/check-deploy.ts contracts/deployments/<chainId>.json [--rpc <url>]");
    process.exit(2);
  }
  const root = join(import.meta.dir, "..");
  const record = JSON.parse(readFileSync(file, "utf8")) as DeployRecord;
  const ri = args.indexOf("--rpc");
  const rpc = ri >= 0 ? args[ri + 1]! : process.env.ELYSIUM_RPC_URL || networkFor(record.chainId).rpcUrl || "";
  const addr = (n: string) => {
    const p = join(root, ".wallets", `${n}.addr`);
    return existsSync(p) ? (readFileSync(p, "utf8").trim() as Address) : undefined;
  };
  let artifacts: Record<keyof DeployRecord["contracts"], Artifact>;
  try {
    artifacts = loadArtifacts(join(root, "contracts", "out"));
  } catch {
    console.error('no build artifacts: run "forge build" in contracts/ first');
    process.exit(2);
  }
  const lines = await checkDeploy({
    record,
    reader: viemReader(rpc),
    artifacts,
    lockArtifact: loadLockArtifact(join(root, "contracts", "out")),
    markets: [...JSON.parse(readFileSync(join(root, "contracts", "script", "markets.json"), "utf8")).clubs, ...(networkFor(record.chainId).mainnet ? [] : (record.markets?.testOnly ?? [LEGACY_TEST_MARKET]))],
    expected: { signerA: addr("clubora-signer-a"), signerB: addr("clubora-signer-b"), windowKeeper: addr("clubora-window-keeper"), proposer: addr("clubora-timelock-proposer") },
    compiler: compilerSettings(join(root, "contracts", "out")),
  });
  console.log(`check-deploy ${file} (chain ${record.chainId}, commit ${record.commit})`);
  for (const l of lines) console.log(`  ${l.ok === null ? "----" : l.ok ? "PASS" : "FAIL"}  ${l.what.padEnd(34)} ${l.detail}`);
  const bad = lines.filter((l) => l.ok === false).length;
  console.log(bad ? `\nFAIL (${bad})` : "\nPASS");
  process.exit(bad ? 1 : 0);
}

