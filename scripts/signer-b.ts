/**
 * Operator helper for oracle signer B as its own service (SPEC_NOTES N-093; docs/TESTNET.md).
 * Public addresses and file paths only: it never reads, prints or sends a key, a password or the
 * shared secret's contents.
 *
 *   ssh cofer-server cat clubora-signer/keystore.json.addr | bun scripts/signer-b.ts set-address 46630
 *       takes signer B's address (made on the server) as the deploy's ORACLE_SIGNER_B
 *       (contracts/.env) and .wallets/clubora-signer-b.addr (the old one is kept as .addr.old), and
 *       points the worker at the service in .env.<chain> (ORACLE_SIGNER_B_URL, _SECRET_FILE)
 *   bun scripts/signer-b.ts serve-command 46630
 *       prints the command to run on the server, with the deployed ClubOracle and the chain's RPC
 *   bun scripts/signer-b.ts check 46630
 *       through the tunnel: the service answers an authenticated request, signs for this chain and
 *       oracle, and its address is ClubOracle's signer B and the one in .wallets. PASS or FAIL.
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http, getAddress, isAddress, type Address } from "viem";
import { networkFor } from "../src/config/networks.ts";
import { upsertEnv } from "./wallets-env.ts";
import { RemoteOracleSigner } from "../src/signer/signer.ts";
import { clubOracleAbi } from "../src/chain/abi.ts";

const ROOT = join(import.meta.dir, "..");
export const SIGNER_B_URL = "http://127.0.0.1:8788";
export const SIGNER_B_SECRET_FILE = "~/.clubora/signer-b.secret";

const readEnv = (file: string): Record<string, string> =>
  existsSync(file) ? Object.fromEntries(readFileSync(file, "utf8").split("\n").flatMap((l) => (/^([A-Z0-9_]+)=(.*)$/.test(l) ? [[l.split("=")[0]!, l.slice(l.indexOf("=") + 1).trim()]] : []))) : {};

function upsert(file: string, vars: Record<string, string>) {
  writeFileSync(file, upsertEnv(existsSync(file) ? readFileSync(file, "utf8") : "", vars));
  chmodSync(file, 0o600);
}

export function serveCommand(chainId: number, oracle: string, rpc: string): string {
  return [
    `cd ~/clubora-signer && SIGNER_B_KEYSTORE=keystore.json SIGNER_B_SECRET_FILE=secret`,
    `SIGNER_B_CHAIN_ID=${chainId} SIGNER_B_ORACLE=${oracle} SIGNER_B_RPC_URL=${rpc} bun signer-b.js serve`,
  ].join(" ");
}

async function main() {
  const [cmd, chainArg] = process.argv.slice(2);
  const chainId = Number(chainArg ?? 46630);
  const net = networkFor(chainId);
  if (net.mainnet) throw new Error("test chains only here; mainnet signer B is set up by the owner");

  if (cmd === "set-address") {
    const text = (await Bun.stdin.text()).trim();
    if (!isAddress(text)) throw new Error("stdin is not an address (expected the server's keystore.json.addr)");
    const a = getAddress(text);
    const addrFile = join(ROOT, ".wallets", "clubora-signer-b.addr");
    if (existsSync(addrFile) && readFileSync(addrFile, "utf8").trim().toLowerCase() !== a.toLowerCase() && !existsSync(`${addrFile}.old`)) copyFileSync(addrFile, `${addrFile}.old`);
    writeFileSync(addrFile, `${a}\n`);
    upsert(join(ROOT, "contracts", ".env"), { ORACLE_SIGNER_B: a });
    upsert(join(ROOT, `.env.${chainId}`), { ORACLE_SIGNER_B_URL: SIGNER_B_URL, ORACLE_SIGNER_B_SECRET_FILE: SIGNER_B_SECRET_FILE });
    console.log(`signer B ${a}: ORACLE_SIGNER_B in contracts/.env, .wallets/clubora-signer-b.addr${existsSync(`${addrFile}.old`) ? " (old address kept in .addr.old)" : ""}`);
    console.log(`.env.${chainId}: ORACLE_SIGNER_B_URL=${SIGNER_B_URL}, ORACLE_SIGNER_B_SECRET_FILE=${SIGNER_B_SECRET_FILE}`);
    return;
  }

  const env = readEnv(join(ROOT, `.env.${chainId}`));
  const oracle = env.ELYSIUM_ORACLE;
  const rpc = env.ELYSIUM_RPC_URL || net.rpcUrl;
  if (!oracle || !rpc) throw new Error(`.env.${chainId} has no ELYSIUM_ORACLE yet: deploy first (then bun scripts/deployed-env.ts ${chainId})`);

  if (cmd === "serve-command") {
    console.log(serveCommand(chainId, oracle, rpc));
    return;
  }

  if (cmd === "check") {
    const url = env.ORACLE_SIGNER_B_URL || SIGNER_B_URL;
    const secretFile = (env.ORACLE_SIGNER_B_SECRET_FILE || SIGNER_B_SECRET_FILE).replace(/^~/, homedir());
    let bad = 0;
    const line = (ok: boolean, what: string, detail: string) => {
      if (!ok) bad++;
      console.log(`  ${ok ? "PASS" : "FAIL"}  ${what.padEnd(26)} ${detail}`);
    };
    line(existsSync(secretFile), "shared secret file", existsSync(secretFile) ? "present (contents not read here)" : `${secretFile} missing`);
    if (!existsSync(secretFile)) process.exit(1);
    let info: Awaited<ReturnType<typeof RemoteOracleSigner.info>> | undefined;
    try {
      info = await RemoteOracleSigner.info(url, readFileSync(secretFile, "utf8").trim());
      line(true, "service answers", `${url} (authenticated)`);
    } catch (e) {
      line(false, "service answers", `${url}: ${(e as Error).message.split("\n")[0]} (is the SSH tunnel up and the service serving?)`);
      process.exit(1);
    }
    line(info.chainId === chainId, "chain", `${info.chainId}`);
    line(info.oracle.toLowerCase() === oracle.toLowerCase(), "oracle", info.oracle);
    const pub = createPublicClient({ transport: http(rpc) });
    const onchain = (await pub.readContract({ address: oracle as Address, abi: clubOracleAbi, functionName: "signerB" })) as Address;
    line(onchain.toLowerCase() === info.address.toLowerCase(), "ClubOracle.signerB", `${onchain} vs service ${info.address}`);
    const a = join(ROOT, ".wallets", "clubora-signer-b.addr");
    const local = existsSync(a) ? readFileSync(a, "utf8").trim() : "";
    line(local.toLowerCase() === info.address.toLowerCase(), ".wallets address", local || "missing");
    const signerA = (await pub.readContract({ address: oracle as Address, abi: clubOracleAbi, functionName: "signerA" })) as Address;
    line(signerA.toLowerCase() !== info.address.toLowerCase(), "B is not A", `signer A ${signerA}`);
    console.log(bad ? `\nFAIL (${bad})` : "\nPASS");
    process.exit(bad ? 1 : 0);
  }
  console.log("usage: bun scripts/signer-b.ts set-address|serve-command|check [chainId]");
}

if (import.meta.main) await main();
