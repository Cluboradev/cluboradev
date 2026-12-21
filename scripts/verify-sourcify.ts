/**
 * Verifies on Sourcify every contract a deploy created, then records the result in
 * contracts/deployments/<chain>.json (`sourceVerified`). Reads only public data and sends only source
 * code and addresses to Sourcify; no key is used.
 *   bun scripts/verify-sourcify.ts 99901        mainnet: the DeployLaunch run
 *   bun scripts/verify-sourcify.ts 46630        a test chain: the DeployTier2 and DeployToken runs, and DemoPositionLock if run
 * Run from the repo root after `forge build` of the same commit as the deploy. Each contract is sent with
 * `forge verify-contract --verifier sourcify`, then read back from Sourcify's API: "exact_match" (also the
 * metadata) or "match" (the bytecode) passes. Prints one line per contract and exits 1 if any did not match.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRun } from "./deployed-env.ts";

type Run = { transactions: { transactionType: string; contractName?: string; contractAddress?: string }[] };

const ROOT = join(import.meta.dir, "..");
const C = join(ROOT, "contracts");
const API = "https://sourcify.dev/server";

/** every contract a run created (CREATE and CREATE2), by name and address */
export function createdContracts(runs: Run[]): { name: string; address: string }[] {
  const out: { name: string; address: string }[] = [];
  for (const r of runs)
    for (const t of r.transactions)
      if ((t.transactionType === "CREATE" || t.transactionType === "CREATE2") && t.contractName && t.contractAddress)
        if (!out.some((o) => o.address.toLowerCase() === t.contractAddress!.toLowerCase())) out.push({ name: t.contractName, address: t.contractAddress });
  return out;
}

async function status(chainId: number, address: string): Promise<string> {
  const r = await fetch(`${API}/v2/contract/${chainId}/${address}`, { signal: AbortSignal.timeout(30_000) });
  if (r.status === 404) return "none";
  if (!r.ok) return `error ${r.status}`;
  const j = (await r.json()) as { match?: string | null };
  return j.match ?? "none";
}

if (import.meta.main) {
  const chainId = Number(process.argv[2]);
  if (!chainId) throw new Error("usage: bun scripts/verify-sourcify.ts <chain id>");
  const runs = (chainId === 99901 ? ["DeployLaunch.s.sol"] : ["DeployTier2.s.sol", "DeployToken.s.sol"]).map((f) => readRun(C, f, chainId) as Run | undefined);
  if (runs.some((r) => !r)) throw new Error(`no broadcast record for chain ${chainId}`);
  // test chains: the position lock demo (N-134), when it was run
  const demo = chainId === 99901 ? undefined : readRun(C, "DemoPositionLock.s.sol", chainId);
  if (demo) runs.push(demo as Run);
  const list = createdContracts(runs as Run[]);
  const results: Record<string, string> = {};
  for (const { name, address } of list) {
    let s = await status(chainId, address);
    if (s !== "exact_match" && s !== "match") {
      const p = Bun.spawnSync(["forge", "verify-contract", address, name, "--verifier", "sourcify", "--chain", String(chainId), "--watch"], { cwd: C });
      if (p.exitCode !== 0) console.log(`  forge: ${p.stderr.toString().trim().split("\n").pop()}`);
      for (let i = 0; i < 10 && s !== "exact_match" && s !== "match"; i++) {
        await Bun.sleep(3000);
        s = await status(chainId, address);
      }
    }
    results[address] = s;
    console.log(`${s === "exact_match" || s === "match" ? "PASS" : "FAIL"} ${name} ${address} ${s}`);
  }
  const ok = Object.values(results).every((s) => s === "exact_match" || s === "match");
  const out = join(C, "deployments", `${chainId}.json`);
  if (existsSync(out)) {
    const rec = JSON.parse(readFileSync(out, "utf8"));
    const exact = Object.values(results).filter((s) => s === "exact_match").length;
    rec.sourceVerified = ok ? `Sourcify: ${list.length} contracts, ${exact} exact and ${list.length - exact} bytecode matches (${new Date().toISOString().slice(0, 10)})` : false;
    writeFileSync(out, JSON.stringify(rec, null, 2) + "\n");
    console.log(`recorded in contracts/deployments/${chainId}.json: ${rec.sourceVerified || "not verified"}`);
  }
  if (!ok) process.exit(1);
}
