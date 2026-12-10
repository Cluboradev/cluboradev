# Deploy runbook

Nothing here runs without the operator. Keys live in Foundry keystores (`cast wallet import`
asks for the password at a hidden prompt). No key or password goes into a file, an env var or chat.

## Tier 2 on Elysium (M3)

Contracts: `ClubOracle` (two signer keys), `PerpEngine` (UUPS proxy, owner = 48-hour
`TimelockController`), `LiquidityPool`. The script lists the 280 markets in `script/markets.json`
(regenerate with `bun src/markets/catalog.ts`).

### Inputs (public addresses only, in `contracts/.env`, which you fill in yourself)

| Variable | Meaning |
|---|---|
| `ELYSIUM_TESTNET_RPC_URL` / `ELYSIUM_MAINNET_RPC_URL` | RPC endpoints |
| `ORACLE_SIGNER_A`, `ORACLE_SIGNER_B` | addresses of the two oracle signer keys (B§7) |
| `TIMELOCK_PROPOSER` | multisig that schedules upgrades and parameter changes |
| `TIMELOCK_EXECUTOR` | executor (defaults to the proposer) |
| `FEE_RECIPIENT` | FeeRouter (M6), or the treasury until FeeRouter is deployed |
| `WINDOW_KEEPER` | backend address that opens live-result windows |
| `USDC_ADDRESS` | USDC on Elysium (required on mainnet; on testnet a test token is deployed if empty) |
| `MAINTENANCE_BPS`, `MAX_FUNDING_PER_DAY_1E18` | optional (defaults 1000 = 10%, 1e15 = 0.1%/day; N-039, N-040) |

### One-time: import the deployer key (hidden prompt)

```
cast wallet import clubora-deployer --interactive
```

### Testnet (Elysium 99801)

```
cd contracts && source .env
forge script script/DeployTier2.s.sol --tc DeployTier2 \
  --rpc-url elysium_testnet --account clubora-deployer --broadcast
```

### Mainnet (Elysium 99901): operator only

```
cd contracts && source .env
CONFIRM_MAINNET=99901 forge script script/DeployTier2.s.sol --tc DeployTier2 \
  --rpc-url elysium_mainnet --account clubora-deployer --broadcast
```

The script refuses any chain other than 99801/99901, refuses mainnet without
`CONFIRM_MAINNET=99901`, and refuses mainnet without a real `USDC_ADDRESS`.

After deployment, record the printed addresses in the backend `.env` (`ELYSIUM_ORACLE`,
`ELYSIUM_ENGINE`, `ELYSIUM_POOL`, `ELYSIUM_USDC`).

## Tier 1 on HyperCore (M5)

The plan for both routes (`--route own` for our own exchange via Kinetiq Launch, `--route sub` for
a sub-deployer on an existing exchange) prints without sending:

```
bun scripts/hip3-deploy.ts --route own --dex <name>
```

### Testnet

```
bun scripts/hip3-deploy.ts --route own --dex <name> --send     # key at the hidden prompt
```

### Mainnet: operator only, after the Launch stake (1,000 HYPE bond + ≥ 500K HYPE pool before fund())

```
CONFIRM_MAINNET=hyperliquid bun scripts/hip3-deploy.ts --route own --dex <name> --send --mainnet
```

Then set `HL_DEX`, `HL_ASSETS` (club id → coin), `HL_ASSET_INDEX`, `HL_ORACLE_UPDATER_KEY`,
`HL_BUILDER_ADDRESS` in `.env` (builder fee: base 0.05%, cut by staking tiers, N-063), and start `bun src/services/hc.ts`.
Halts: `bun scripts/hc-halt.ts <clubId> <dissolved|expelled>`.

## $CLBR suite on Elysium (M6)

Inputs: `USDC_ADDRESS`, `ELYSIUM_ENGINE`, `CLBR_TREASURY`, `CLBR_SUPPLY`, `OPS_INSURANCE`,
`PROMOTION_ADMIN` (multisig), `SWAP_ROUTER`, `BUYBACK_KEEPER`, `STAKING_TIER_MIN`,
`STAKING_TIER_DISCOUNT_BPS` (comma lists).

```
forge script script/DeployToken.s.sol --tc DeployToken --rpc-url elysium_testnet --account clubora-deployer --broadcast
# mainnet: CONFIRM_MAINNET=99901 ... --rpc-url elysium_mainnet   (operator only)
```

The script prints two calls for the engine (`setStaking`, and `setParams` with fee recipient =
FeeRouter). The timelock multisig schedules them, and they execute after 48 hours. Then set
`CLBR_STAKING` and `FAN_LEAGUES` in the backend `.env`.

## Monthly promotion (M6)

1. On the 1st: `candidate()` (src/services/promotion.ts) gives the top Tier-2 market by 30-day volume.
2. The promotion admin opens the PromotionVotes round for it (on chain).
3. After it ends: `finalize`, then `record()` writes the `promotions` row (vote %, auction price).
4. If it passed: `slotPlan()` gives the registerAsset action for the next HIP-3 slot. You buy it
   at the deploy auction, then `markListed()` sets the club to Tier 1.
