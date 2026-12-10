import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertNetwork, networkFor, NETWORKS } from "../src/config/networks.ts";
import { loadConfig } from "../src/config/index.ts";
import { allApiTexts } from "../src/api/texts.ts";
import { methodology } from "../src/content/methodology.ts";
import { SPORTS } from "../src/spec/params.ts";

/** N-084: a test-only network target next to Elysium testnet and mainnet; mainnet stays 99901. */
const ROOT = new URL("..", import.meta.url).pathname;
const testnetHL = "https://api.hyperliquid-testnet.xyz";

describe("network targets", () => {
  test("allowed chains: 99901 mainnet, 99801 testnet, 46630 test-only; nothing else", () => {
    expect(Object.keys(NETWORKS).map(Number).sort()).toEqual([46630, 99801, 99901]);
    expect(Object.values(NETWORKS).filter((n) => n.mainnet).map((n) => n.chainId)).toEqual([99901]);
    expect(networkFor(46630).testOnly).toBe(true);
    expect(networkFor(46630).gasSymbol).toBe("ETH");
    expect(() => networkFor(1)).toThrow("not an allowed target");
  });

  test("config refuses unknown chains and a test-only chain with Hyperliquid mainnet", () => {
    expect(loadConfig({ ELYSIUM_CHAIN_ID: "46630", HL_API_URL: testnetHL }).ELYSIUM_CHAIN_ID).toBe(46630);
    expect(() => loadConfig({ ELYSIUM_CHAIN_ID: "42161" })).toThrow();
    expect(() => loadConfig({ ELYSIUM_CHAIN_ID: "46630", HL_API_URL: "https://api.hyperliquid.xyz" })).toThrow("test-only");
  });

  test("services refuse an RPC serving a different chain than configured", async () => {
    await expect(assertNetwork({ ELYSIUM_CHAIN_ID: 46630, HL_API_URL: testnetHL }, async () => 46630)).resolves.toMatchObject({ testOnly: true });
    await expect(assertNetwork({ ELYSIUM_CHAIN_ID: 46630, HL_API_URL: testnetHL }, async () => 99801)).rejects.toThrow("serves chain 99801");
    await expect(assertNetwork({ ELYSIUM_CHAIN_ID: 99901, HL_API_URL: testnetHL }, async () => 46630)).rejects.toThrow();
  });
});

describe("the test-only chain's name stays out of the product", () => {
  const NAME = /robinhood/i;
  // the only places it may appear: the test config, the testnet doc, and tests
  const ALLOWED = ["src/config/test-networks.ts", "docs/TESTNET.md"];
  const files = (dir: string): string[] =>
    readdirSync(join(ROOT, dir)).flatMap((f) => {
      const rel = join(dir, f);
      if (["node_modules", "lib", "out", "cache", "broadcast", ".git", "test"].includes(f)) return [];
      return statSync(join(ROOT, rel)).isDirectory() ? files(rel) : /\.(ts|sol|md|json|toml|sh)$/.test(f) ? [rel] : [];
    });

  test("source, contracts, scripts and docs", () => {
    const hits = ["src", "scripts", "contracts", "docs"].flatMap(files).filter((f) => !ALLOWED.includes(f) && NAME.test(readFileSync(join(ROOT, f), "utf8")));
    expect(hits).toEqual([]);
  });

  test("API text and methodology", async () => {
    for (const t of await allApiTexts()) expect(NAME.test(t)).toBe(false);
    for (const s of SPORTS) expect(NAME.test(JSON.stringify(methodology(s)))).toBe(false);
  });
});

describe("deployed-env (after a testnet deploy)", async () => {
  const { deployedVars } = await import("../scripts/deployed-env.ts");
  const tx = (contractName: string, contractAddress: string) => ({ transactionType: "CREATE", contractName, contractAddress });
  const tier2 = {
    transactions: [tx("TestnetUSDC", "0x01"), tx("ClubOracle", "0x02"), tx("PerpEngine", "0x03"), tx("ERC1967Proxy", "0x04"), tx("LiquidityPool", "0x05"), { transactionType: "CALL" }, tx("TimelockController", "0x06")],
    receipts: [{ blockNumber: "0x2a" }, { blockNumber: "0x2b" }],
  };
  test("maps the broadcast record to the service and suite env vars", () => {
    const v = deployedVars(46630, tier2, undefined, { proposer: "0xpp" });
    expect(v.services).toMatchObject({ ELYSIUM_CHAIN_ID: "46630", ELYSIUM_ORACLE: "0x02", ELYSIUM_ENGINE: "0x04", ELYSIUM_POOL: "0x05", ELYSIUM_USDC: "0x01", ELYSIUM_FROM_BLOCK: "42" });
    expect(v.services.ELYSIUM_RPC_URL).toStartWith("https://");
    expect(v.contracts).toMatchObject({ USDC_ADDRESS: "0x01", ELYSIUM_ENGINE: "0x04", TIMELOCK: "0x06", CLBR_TREASURY: "0xpp" });
  });
  test("refuses mainnet", () => {
    expect(() => deployedVars(99901, tier2, undefined, {})).toThrow("testnets only");
  });
});
