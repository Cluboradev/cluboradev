import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devKey } from "./helpers/dev-keys.ts";
import { wire, printedCalls } from "../scripts/timelock-wire.ts";

/** Local anvil chain with the test-only chain id 46630: real deploy scripts, 0-second timelock (N-085). */
const CONTRACTS = join(import.meta.dir, "../contracts");
const PORT = 18_571;
const RPC = `http://127.0.0.1:${PORT}`;
const deployer = privateKeyToAccount(devKey(0));
const proposer = privateKeyToAccount(devKey(1));
const have = Bun.which("anvil") && Bun.which("forge") && existsSync(join(CONTRACTS, "lib/openzeppelin-contracts"));
const pub = createPublicClient({ transport: http(RPC) });
const engineAbi = parseAbi(["function staking() view returns (address)", "function feeRecipient() view returns (address)"]);

let anvil: ReturnType<typeof Bun.spawn> | undefined;
const tmp = mkdtempSync(join(tmpdir(), "clubora-wire-"));
const forge = (script: string, tc: string, broadcast: string, env: Record<string, string>) => {
  const p = Bun.spawnSync(["forge", "script", script, "--tc", tc, "--rpc-url", RPC, "--broadcast", "--private-key", devKey(0)], { cwd: CONTRACTS, env: { ...process.env, FOUNDRY_BROADCAST: broadcast, ...env } });
  const out = p.stdout.toString();
  if (p.exitCode !== 0) throw new Error(out + p.stderr.toString());
  return out;
};
const pick = (out: string, label: string) => new RegExp(`${label.replace(/[()]/g, "\\$&")} (0x[0-9a-fA-F]{40})`).exec(out)![1] as Address;
const base = { ORACLE_SIGNER_A: deployer.address, ORACLE_SIGNER_B: proposer.address, TIMELOCK_PROPOSER: proposer.address, FEE_RECIPIENT: deployer.address, WINDOW_KEEPER: deployer.address, USDC_ADDRESS: "" };
const tokenEnv = (usdc: Address, engine: Address) => ({
  USDC_ADDRESS: usdc, ELYSIUM_ENGINE: engine, CLBR_TREASURY: deployer.address, CLBR_SUPPLY: "1000000000000000000000000000", OPS_INSURANCE: deployer.address,
  SWAP_ROUTER: deployer.address, BUYBACK_KEEPER: deployer.address, STAKING_TIER_MIN: "1000000000000000000000", STAKING_TIER_DISCOUNT_BPS: "1000",
});
/** deploys Tier 2 and the suite into their own broadcast folder; returns what wire() needs */
const deployAll = (name: string, extra: Record<string, string> = {}) => {
  const broadcastDir = join(tmp, name);
  const t2 = forge("script/DeployTier2.s.sol", "DeployTier2", broadcastDir, { ...base, ...extra });
  const tok = forge("script/DeployToken.s.sol", "DeployToken", broadcastDir, tokenEnv(pick(t2, "USDC"), pick(t2, "PerpEngine (proxy)")));
  const deployLog = join(tmp, `${name}.log`);
  writeFileSync(deployLog, tok);
  return { t2, tok, broadcastDir, deployLog, engine: pick(t2, "PerpEngine (proxy)"), router: pick(tok, "FeeRouter"), staking: pick(tok, "CLBRStaking") };
};

describe.skipIf(!have)("timelock-wire on a local 46630 chain", () => {
  const logs: string[] = [];
  const deps = (d: ReturnType<typeof deployAll>, over: Partial<Parameters<typeof wire>[0]> = {}) => ({
    rpcUrl: RPC, chainId: 46630, contractsDir: CONTRACTS, broadcastDir: d.broadcastDir, deployLog: d.deployLog, proposerAddr: proposer.address, proposer: async () => proposer, log: (s: string) => void logs.push(s), ...over,
  });
  beforeAll(async () => {
    anvil = Bun.spawn(["anvil", "--chain-id", "46630", "--port", String(PORT), "--silent"], { stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getBlockNumber();
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
  });
  afterAll(() => {
    anvil?.kill();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("the test chain deploys a 0-second timelock; schedule and execute both calls; PASS; a re-run sends nothing", async () => {
    const d = deployAll("zero");
    expect(d.t2).toContain("timelock delay seconds 0");
    expect(printedCalls(d.tok)).toHaveLength(2);
    expect(await wire(deps(d))).toBe(true);
    expect(logs.at(-1)).toBe("PASS");
    expect((await pub.readContract({ address: d.engine, abi: engineAbi, functionName: "staking" })).toLowerCase()).toBe(d.staking.toLowerCase());
    expect((await pub.readContract({ address: d.engine, abi: engineAbi, functionName: "feeRecipient" })).toLowerCase()).toBe(d.router.toLowerCase());
    const n = logs.length;
    expect(await wire(deps(d, { proposer: async () => undefined }))).toBe(true); // no key needed
    expect(logs.slice(n).some((l) => l.includes("already set: nothing sent"))).toBe(true);
  }, 120_000);

  test("refuses: a timelock delay other than 0, another keystore, a wrong chain, an older deploy output", async () => {
    const d = deployAll("delayed", { TIMELOCK_DELAY_SECONDS: "172800" });
    expect(d.t2).toContain("timelock delay seconds 172800");
    expect(await wire(deps(d))).toBe(false);
    expect(logs.at(-1)).toContain("not 0");
    const z = deployAll("zero2");
    expect(await wire(deps(z, { proposer: async () => deployer }))).toBe(false);
    expect(logs.at(-1)).toContain("is not clubora-timelock-proposer");
    expect(await wire(deps(z, { chainId: 99901 }))).toBe(false);
    expect(logs.at(-1)).toContain("not a test chain");
    expect(await wire(deps(z, { chainId: 99801 }))).toBe(false);
    expect(logs.at(-1)).toContain("serves chain 46630");
    expect(await wire(deps(z, { deployLog: d.deployLog }))).toBe(false); // the other deploy's output
    expect(logs.at(-1)).toContain("do not match");
    expect((await pub.readContract({ address: z.engine, abi: engineAbi, functionName: "staking" })).toLowerCase()).toBe("0x0000000000000000000000000000000000000000");
  }, 180_000);
});
