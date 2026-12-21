/**
 * After a testnet deploy: reads Forge's broadcast records for a chain and writes the deployed
 * addresses into two env files named after the chain, so nothing has to be copied by hand:
 *   .env.<chain>            services (ELYSIUM_CHAIN_ID, ELYSIUM_RPC_URL, ORACLE/ENGINE/POOL/USDC,
 *                           FROM_BLOCK, CLBR_STAKING, FAN_LEAGUES)
 *   contracts/.env.<chain>  the $CLBR suite deploy (USDC_ADDRESS, ELYSIUM_ENGINE, TIMELOCK) plus
 *                           test-only placeholders for its owner-chosen parameters
 * Public addresses only; no key or password is read or written. Testnets only.
 *
 *   bun scripts/deployed-env.ts 46630
 */
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { networkFor } from "../src/config/networks.ts";
import { upsertEnv } from "./wallets-env.ts";

const ROOT = join(import.meta.dir, "..");

export type Run = { transactions: { transactionType: string; contractName?: string; contractAddress?: string }[]; receipts: { blockNumber: string }[]; timestamp?: number };

/**
 * Forge's broadcast record of a script on a chain. A launch resumed with `--sig finishLaunch()` (LAUNCH-DAY
 * Box 6b) is written by Forge to finishLaunch-latest.json, while run-latest.json keeps the stopped run: when
 * the resume is the later of the two, both are read as one run, the resume's contracts first (they are the
 * live ones when a name was deployed twice; review L-32).
 */
export function readRun(contractsDir: string, script: string, chainId: number, broadcastDir = join(contractsDir, "broadcast")): Run | undefined {
  const dir = join(broadcastDir, script, String(chainId));
  const load = (f: string) => (existsSync(join(dir, f)) ? (JSON.parse(readFileSync(join(dir, f), "utf8")) as Run) : undefined);
  const run = load("run-latest.json");
  const resume = load("finishLaunch-latest.json");
  if (!resume) return run;
  if (!run) return resume;
  if ((resume.timestamp ?? 0) < (run.timestamp ?? 0)) return run; // an older resume, before a fresh launch run
  return { ...run, transactions: [...resume.transactions, ...run.transactions], receipts: [...resume.receipts, ...run.receipts], timestamp: resume.timestamp };
}

export const created = (run: Run | undefined, name: string) => run?.transactions.find((t) => t.transactionType === "CREATE" && t.contractName === name)?.contractAddress;

export function deployedVars(chainId: number, tier2: Run, token: Run | undefined, wallets: Record<string, string | undefined>, keptUsdc?: string) {
  const net = networkFor(chainId);
  if (net.mainnet) throw new Error("testnets only");
  const fromBlock = Math.min(...tier2.receipts.map((r) => Number(BigInt(r.blockNumber))));
  // a Tier-2-only redeploy with USDC_ADDRESS set keeps the test USDC of the record (N-133 redeploy)
  const usdc = created(tier2, "TestnetUSDC") ?? keptUsdc;
  const engine = created(tier2, "ERC1967Proxy");
  const services = {
    ELYSIUM_CHAIN_ID: String(chainId),
    ELYSIUM_RPC_URL: net.rpcUrl,
    ELYSIUM_ORACLE: created(tier2, "ClubOracle"),
    ELYSIUM_ENGINE: engine,
    ELYSIUM_POOL: created(tier2, "LiquidityPool"),
    ELYSIUM_USDC: usdc,
    ELYSIUM_FROM_BLOCK: String(fromBlock),
    CLBR_STAKING: created(token, "CLBRStaking"),
    FAN_LEAGUES: created(token, "FanLeagues"),
  };
  const p = wallets.proposer; // test-only placeholders: on mainnet these are owner choices (docs/DEPLOY.md)
  const contracts = {
    USDC_ADDRESS: usdc,
    ELYSIUM_ENGINE: engine,
    TIMELOCK: created(tier2, "TimelockController"),
    CLBR_TREASURY: p,
    CLBR_SUPPLY: "1000000000000000000000000000",
    OPS_INSURANCE: p,
    SWAP_ROUTER: p, // no DEX on the test chain; buy-and-burn swaps are not exercised there
    BUYBACK_KEEPER: p,
    STAKING_TIER_MIN: "1000000000000000000000,10000000000000000000000",
    STAKING_TIER_DISCOUNT_BPS: "1000,2500",
  };
  return { services, contracts };
}

function write(file: string, vars: Record<string, string | undefined>) {
  const path = join(ROOT, file);
  writeFileSync(path, upsertEnv(existsSync(path) ? readFileSync(path, "utf8") : "", vars));
  chmodSync(path, 0o600);
}

if (import.meta.main) {
  const chainId = Number(process.argv[2] ?? "46630");
  const contractsDir = join(ROOT, "contracts");
  const tier2 = readRun(contractsDir, "DeployTier2.s.sol", chainId);
  if (!tier2) throw new Error(`no Tier 2 deploy record for chain ${chainId} (contracts/broadcast/DeployTier2.s.sol/${chainId})`);
  const token = readRun(contractsDir, "DeployToken.s.sol", chainId);
  const addr = (n: string) => (existsSync(join(ROOT, ".wallets", `${n}.addr`)) ? readFileSync(join(ROOT, ".wallets", `${n}.addr`), "utf8").trim() : undefined);
  const recFile = join(contractsDir, "deployments", `${chainId}.json`);
  const keptUsdc = existsSync(recFile) ? (JSON.parse(readFileSync(recFile, "utf8")).contracts?.usdc as string | undefined) : undefined;
  const v = deployedVars(chainId, tier2, token, { proposer: addr("clubora-timelock-proposer") }, keptUsdc);
  write(`.env.${chainId}`, v.services);
  write(`contracts/.env.${chainId}`, v.contracts);
  for (const [k, x] of [...Object.entries(v.services), ...Object.entries(v.contracts)]) if (/ADDRESS|ORACLE|ENGINE|POOL|USDC|TIMELOCK|STAKING|LEAGUES/.test(k)) console.log(`${k.padEnd(20)} ${x ?? "(not deployed yet)"}`);
  console.log(`wrote .env.${chainId} and contracts/.env.${chainId}`);
}
