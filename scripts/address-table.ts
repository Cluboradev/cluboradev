/**
 * Writes the contract table (with explorer links) for a test chain's deployment record into
 * docs/TESTNET.md, between `<!-- addresses:<chainId> -->` and `<!-- /addresses -->`. The test
 * chain's name stays out of the README (N-084), so the README links to this table.
 *   bun scripts/address-table.ts [chainId=46630]           rewrite the table
 *   bun scripts/address-table.ts [chainId=46630] --check   exit 1 if it is out of step
 */
import { readFileSync, writeFileSync } from "node:fs";
import { TEST_ONLY_NETWORKS } from "../src/config/test-networks.ts";

const LABELS: Record<string, string> = {
  clubOracle: "ClubOracle",
  perpEngine: "PerpEngine (proxy)",
  perpEngineImplementation: "PerpEngine implementation",
  liquidityPool: "LiquidityPool",
  timelock: "TimelockController",
  usdc: "USDC (test token)",
  clbrToken: "CLBRToken",
  clbrStaking: "CLBRStaking",
  buybackBurn: "BuybackBurn",
  feeRouter: "FeeRouter",
  promotionVotes: "PromotionVotes",
  fanLeagues: "FanLeagues",
};

export function addressTable(chainId: number, record: { commit: string; deployedAt?: string; contracts: Record<string, string> }): string {
  const net = TEST_ONLY_NETWORKS[chainId as keyof typeof TEST_ONLY_NETWORKS];
  if (!net) throw new Error(`chain ${chainId} is not a test-only network`);
  const rows = Object.entries(record.contracts).map(([k, a]) => `| ${LABELS[k] ?? k} | [\`${a}\`](${net.explorer}/address/${a}) |`);
  return [
    `Deployed from commit \`${record.commit}\`${record.deployedAt ? ` on ${record.deployedAt.slice(0, 10)}` : ""} (record: \`contracts/deployments/${chainId}.json\`; written by \`bun scripts/address-table.ts\`).`,
    "",
    "| Contract | Address |",
    "|---|---|",
    ...rows,
  ].join("\n");
}

export function withTable(doc: string, chainId: number, table: string): string {
  const open = `<!-- addresses:${chainId} -->`;
  const close = "<!-- /addresses -->";
  const i = doc.indexOf(open);
  const j = doc.indexOf(close, i);
  if (i < 0 || j < 0) throw new Error(`docs/TESTNET.md has no ${open} … ${close} block`);
  return `${doc.slice(0, i + open.length)}\n${table}\n${doc.slice(j)}`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const chainId = Number(args.find((a) => /^\d+$/.test(a)) ?? 46630);
  const record = JSON.parse(readFileSync(`contracts/deployments/${chainId}.json`, "utf8"));
  const doc = readFileSync("docs/TESTNET.md", "utf8");
  const next = withTable(doc, chainId, addressTable(chainId, record));
  if (args.includes("--check")) {
    if (next !== doc) (console.error("docs/TESTNET.md contract table is out of step: run bun scripts/address-table.ts"), process.exit(1));
    console.log("contract table in step");
  } else {
    writeFileSync("docs/TESTNET.md", next);
    console.log(`docs/TESTNET.md: ${Object.keys(record.contracts).length} contracts for chain ${chainId}`);
  }
}
