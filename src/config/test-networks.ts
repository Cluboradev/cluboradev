/**
 * TEST-ONLY network targets (docs/TESTNET.md, SPEC_NOTES N-084). The product runs on Elysium
 * mainnet 99901 only (O "At a glance"). Elysium testnet HYPE could not be obtained, so the Tier 2
 * contracts and the $CLBR suite are also tested on Robinhood Chain testnet (46630), another Arbitrum
 * Orbit chain. Its name appears only here and in docs/TESTNET.md: never in API output, user text
 * or methodology. Nothing here may run against mainnet.
 */
export const TEST_ONLY_NETWORKS = {
  46630: {
    name: "Robinhood Chain testnet",
    rpcUrl: "https://rpc.testnet.chain.robinhood.com",
    explorer: "https://explorer.testnet.chain.robinhood.com",
    gasSymbol: "ETH",
  },
} as const;

export type TestOnlyChainId = keyof typeof TEST_ONLY_NETWORKS;
