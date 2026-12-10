/**
 * Writes the public addresses of the testnet wallets (from .wallets/<name>.addr) and the keystore
 * names into contracts/.env and .env. Never reads or writes a private key or password.
 * Usage: bun scripts/wallets-env.ts
 */
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { TEST_ONLY_NETWORKS } from "../src/config/test-networks.ts";

const ROOT = join(import.meta.dir, "..");
const addr = (name: string) => {
  const p = join(ROOT, ".wallets", `${name}.addr`);
  return existsSync(p) ? readFileSync(p, "utf8").trim() : undefined;
};

export const WALLETS = {
  deployer: "clubora-deployer",
  signerA: "clubora-signer-a",
  signerB: "clubora-signer-b",
  pusher: "clubora-pusher",
  windowKeeper: "clubora-window-keeper",
  liquidator: "clubora-liquidator",
  proposer: "clubora-timelock-proposer",
  hlDeployer: "clubora-hl-deployer",
} as const;

export function upsertEnv(text: string, vars: Record<string, string | undefined>): string {
  const lines = text.split("\n");
  for (const [k, v] of Object.entries(vars)) {
    if (v == null) continue;
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${k}=${v}`);
  }
  return lines.join("\n").replace(/\n*$/, "\n");
}

function write(file: string, vars: Record<string, string | undefined>) {
  const path = join(ROOT, file);
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  writeFileSync(path, upsertEnv(before, vars));
  chmodSync(path, 0o600);
}

if (import.meta.main) {
  const a = Object.fromEntries(Object.entries(WALLETS).map(([k, n]) => [k, addr(n)])) as Record<keyof typeof WALLETS, string | undefined>;
  write("contracts/.env", {
    ELYSIUM_TESTNET_RPC_URL: "https://testnet-rpc.elysium.kinetiq.xyz",
    RH_TESTNET_RPC_URL: TEST_ONLY_NETWORKS[46630].rpcUrl, // test-only target (docs/TESTNET.md, N-084)
    ORACLE_SIGNER_A: a.signerA,
    ORACLE_SIGNER_B: a.signerB,
    TIMELOCK_PROPOSER: a.proposer,
    WINDOW_KEEPER: a.windowKeeper,
    FEE_RECIPIENT: a.proposer, // testnet: an operator address until FeeRouter exists
  });
  write(".env", {
    ELYSIUM_RPC_URL: "https://testnet-rpc.elysium.kinetiq.xyz",
    ELYSIUM_CHAIN_ID: "99801",
    HL_API_URL: "https://api.hyperliquid-testnet.xyz",
    ORACLE_SIGNER_A_KEYSTORE: a.signerA && WALLETS.signerA,
    ORACLE_SIGNER_B_KEYSTORE: a.signerB && WALLETS.signerB,
    ELY_PUSHER_KEYSTORE: a.pusher && WALLETS.pusher,
    WINDOW_KEEPER_KEYSTORE: a.windowKeeper && WALLETS.windowKeeper,
    LIQUIDATOR_KEYSTORE: a.liquidator && WALLETS.liquidator,
    HL_DEPLOYER_KEYSTORE: a.hlDeployer && WALLETS.hlDeployer,
    HL_ORACLE_UPDATER_KEYSTORE: a.hlDeployer && WALLETS.hlDeployer,
    HL_ORACLE_UPDATER: a.hlDeployer,
  });
  for (const [k, n] of Object.entries(WALLETS)) console.log(`${n.padEnd(26)} ${a[k as keyof typeof WALLETS] ?? "(not created yet)"}`);
}
