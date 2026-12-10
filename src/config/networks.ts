import { CHAINS } from "../spec/params.ts";
import { TEST_ONLY_NETWORKS } from "./test-networks.ts";

/**
 * The chains the Elysium-side services and scripts may target. Mainnet is Elysium 99901 only, as
 * the spec says. 99801 is the Elysium testnet (N-003). The test-only entries (N-084) are for testing
 * and can never be combined with mainnet settings.
 */
export interface Network {
  chainId: number;
  mainnet: boolean;
  testOnly: boolean;
  rpcUrl?: string;
  gasSymbol: string;
}

export const NETWORKS: Record<number, Network> = {
  [CHAINS.elysiumMainnet]: { chainId: CHAINS.elysiumMainnet, mainnet: true, testOnly: false, gasSymbol: "HYPE" },
  [CHAINS.elysiumTestnet]: { chainId: CHAINS.elysiumTestnet, mainnet: false, testOnly: false, rpcUrl: "https://testnet-rpc.elysium.kinetiq.xyz", gasSymbol: "HYPE" },
  ...Object.fromEntries(Object.entries(TEST_ONLY_NETWORKS).map(([id, n]) => [id, { chainId: Number(id), mainnet: false, testOnly: true, rpcUrl: n.rpcUrl, gasSymbol: n.gasSymbol }])),
};

export function networkFor(chainId: number): Network {
  const n = NETWORKS[chainId];
  if (!n) throw new Error(`chain ${chainId} is not an allowed target (${Object.keys(NETWORKS).join(", ")})`);
  return n;
}

/**
 * Start-up guard for the services: the configured chain must be allowed, a test-only chain is
 * never paired with Hyperliquid mainnet, and the RPC must actually serve the configured chain.
 */
export async function assertNetwork(cfg: { ELYSIUM_CHAIN_ID: number; HL_API_URL: string }, rpcChainId?: () => Promise<number>): Promise<Network> {
  const n = networkFor(cfg.ELYSIUM_CHAIN_ID);
  if (n.testOnly && !cfg.HL_API_URL.includes("testnet")) throw new Error(`chain ${n.chainId} is test-only; it cannot run with Hyperliquid mainnet`);
  if (rpcChainId) {
    const got = await rpcChainId();
    if (got !== n.chainId) throw new Error(`ELYSIUM_RPC_URL serves chain ${got}, but ELYSIUM_CHAIN_ID is ${n.chainId}`);
  }
  return n;
}
