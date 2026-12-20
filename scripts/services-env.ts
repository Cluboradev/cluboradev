#!/usr/bin/env bun
/**
 * The services' chain settings, made from a deployment record (docs/HOSTING.md): every contract
 * address, the chain, the start block, the keystore NAMES of the server wallets, and the mainnet
 * settings (geo header, alert label threshold, proxy). Public values only: no key, password or token.
 * Prints the lines; the bring-up writes them to /srv/clubora/env/<net>.chain.env.
 *
 *   bun scripts/services-env.ts contracts/deployments/99901.json [--rpc <url>] [--signer-b-port 8798]
 */
import { readFileSync } from "node:fs";
import { networkFor } from "../src/config/networks.ts";
import { ELYSIUM_MAINNET } from "../src/config/elysium-mainnet.ts";

type Rec = { chainId: number; contracts: Record<string, string>; blocks?: Record<string, number> };

export function servicesEnv(rec: Rec, o: { rpc?: string; signerBPort?: number } = {}): string[] {
  const net = networkFor(rec.chainId);
  const c = rec.contracts;
  const need = ["clubOracle", "perpEngine", "liquidityPool", "usdc", "feeRouter", "clbrToken", "clbrStaking", "buybackBurn", "fanLeagues", "promotionVotes", "timelock"];
  const gone = need.filter((k) => !/^0x[0-9a-fA-F]{40}$/.test(c[k] ?? ""));
  if (gone.length) throw new Error(`the record lacks ${gone.join(", ")}`);
  const fromBlock = Math.min(...Object.values(rec.blocks ?? {}).filter((b) => b > 0));
  const rpc = o.rpc ?? (net.mainnet ? ELYSIUM_MAINNET.publicRpc : net.rpcUrl);
  if (!rpc) throw new Error("give --rpc for this chain");
  const lines = [
    `# chain settings from the deployment record (public values only), ${new Date().toISOString().slice(0, 10)}`,
    `ELYSIUM_CHAIN_ID=${rec.chainId}`,
    `ELYSIUM_RPC_URL=${rpc}`,
    `ELYSIUM_ORACLE=${c.clubOracle}`,
    `ELYSIUM_ENGINE=${c.perpEngine}`,
    `ELYSIUM_POOL=${c.liquidityPool}`,
    `ELYSIUM_USDC=${c.usdc}`,
    `ELYSIUM_FEE_ROUTER=${c.feeRouter}`,
    `ELYSIUM_FROM_BLOCK=${Number.isFinite(fromBlock) ? fromBlock : 0}`,
    `CLBR_TOKEN=${c.clbrToken}`,
    `CLBR_STAKING=${c.clbrStaking}`,
    `BUYBACK_BURN=${c.buybackBurn}`,
    `FAN_LEAGUES=${c.fanLeagues}`,
    `PROMOTION_VOTES=${c.promotionVotes}`,
    `TIMELOCK=${c.timelock}`,
    "# server wallets: keystore names in /srv/clubora/.foundry/keystores (passwords at hidden prompts)",
    "ORACLE_SIGNER_A_KEYSTORE=clubora-signer-a",
    "ELY_PUSHER_KEYSTORE=clubora-pusher",
    "WINDOW_KEEPER_KEYSTORE=clubora-window-keeper",
    "LIQUIDATOR_KEYSTORE=clubora-liquidator",
    "# signer B: its own machine, through the SSH tunnel that the bring-up keeps open (N-093)",
    `ORACLE_SIGNER_B_URL=http://127.0.0.1:${o.signerBPort ?? 8798}`,
    "ORACLE_SIGNER_B_SECRET_FILE=/srv/clubora/.secrets/signer-b-secret",
    "# behind Cloudflare (docs/HOSTING.md): geo-block by CF-IPCountry, order limit by client",
    "GEO_COUNTRY_HEADER=cf-ipcountry",
    "API_TRUST_PROXY=1",
    "# V1: HIP3_ROUTE stays unset (N-129)",
  ];
  // the explorer as listed for chain 99901 in the chain registry (ethereum-lists eip155-99901, EIP-3091 links)
  if (net.mainnet) lines.push("ALERT_MIN_GAS=0.1", `ALERT_EXPLORER_URL=${ELYSIUM_MAINNET.explorer}`);
  return lines;
}

if (import.meta.main) {
  const [file, ...rest] = process.argv.slice(2);
  if (!file) {
    console.error("usage: bun scripts/services-env.ts <deployment record> [--rpc <url>] [--signer-b-port <n>]");
    process.exit(2);
  }
  const arg = (k: string) => (rest.indexOf(k) >= 0 ? rest[rest.indexOf(k) + 1] : undefined);
  const port = arg("--signer-b-port");
  console.log(servicesEnv(JSON.parse(readFileSync(file, "utf8")), { rpc: arg("--rpc"), signerBPort: port ? Number(port) : undefined }).join("\n"));
}
