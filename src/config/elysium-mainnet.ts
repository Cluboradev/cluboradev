import type { Address } from "viem";

/**
 * Public contracts already live on Elysium mainnet (99901) that the V1 launch uses (SPEC_NOTES N-131).
 * Read from the chain on 2026-12-17: the Universal Router points at this v4 PoolManager; the
 * PositionManager is "Uniswap v4 Positions NFT" on the same PoolManager and Permit2; USDC is the
 * 6-decimal "USDC" most v4 pools on Elysium pair with. Each one is checked for code before use
 * (DeployLaunch, scripts/rehearse-mainnet.ts). USDC confirmed by the owner (N-132): 6 decimals, the USDC
 * of Bitquery's Elysium token list. The explorer is the one the chain registry lists for 99901
 * (ethereum-lists eip155-99901, EIP-3091: /tx/<hash>, /address/<address>).
 */
export const ELYSIUM_MAINNET = {
  chainId: 99901,
  publicRpc: "https://rpc.elysium.kinetiq.xyz",
  explorer: "https://elysium.kinetiq.xyz",
  usdc: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" as Address,
  universalRouter: "0xA13f7611115752DEB2B13813BDDE16A5073e4b45" as Address,
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address,
  poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1" as Address,
  positionManager: "0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518" as Address,
} as const;
