# $CLBR: supply, allocation, liquidity and buyback

Status: **the owner's numbers (2026-12-17, SPEC_NOTES N-131).** Everything below is enforced by
`contracts/script/DeployLaunch.s.sol` in the one launch run and checked on a fork of Elysium mainnet
(`scripts/rehearse-mainnet.ts`).

$CLBR gives access and a say: fee cuts, promotion votes and fan leagues. A share of trading fees is
returned to stakers as a USDC rebate. **Not an investment, no promised return.**

## The token

| Item | Value | Where |
| --- | --- | --- |
| Name / symbol / decimals | Clubora / CLBR / 18 | `CLBRToken.sol` |
| Total supply | 1,000,000,000 CLBR, minted once in the launch run | `DeployLaunch.SUPPLY` |
| Later minting | None: there is no mint function | `CLBRToken.sol` |
| Burning | Anyone can burn their own; BuybackBurn burns everything it buys | `ERC20Burnable`, `BuybackBurn.sol` |
| Upgradeability | None | `CLBRToken.sol` |
| Use | Access: fee cuts (staking tiers), promotion votes, fan leagues | spec (Overview "Token"), N-073, N-075, N-076 |
| Fee tiers | 1,000 CLBR staked = 10% off the opening fee; 10,000 CLBR = 25% off | `STAKING_TIER_MIN`, `STAKING_TIER_DISCOUNT_BPS` |
| Stake lock | 7 days after each stake | `CLBRStaking.sol`, N-095 |
| Fee split (USDC, not $CLBR) | 80% operations and insurance reserve · 10% treasury · 5% staker rebate · 5% buyback and burn | spec, `FeeRouter.sol` constants |
| Staker rebate | a share of trading fees (5% of net fees) returned to stakers as a USDC rebate, pro rata to stake | spec, N-100, N-131 |

## Allocation (owner, N-131)

| Bucket | Share | CLBR | Unlock | Held by |
| --- | --- | --- | --- | --- |
| Community and ecosystem | 35% | 350,000,000 | linear over 36 months from launch | a `VestingWallet` for the owner's **Clubora Community** wallet |
| Treasury | 20% | 200,000,000 | at launch | the owner's **Clubora Treasury** wallet (Rabby) |
| Team | 15% | 150,000,000 | 12-month cliff, then linear over 36 months | a `VestingWallet` for the owner's **Clubora Team** wallet |
| Launch distribution | 10% | 100,000,000 | at launch | the owner's **Clubora Distribution** wallet (Rabby) |
| Liquidity | 10% | 100,000,000 | at launch, in the USDC/$CLBR pool | a Uniswap v4 position owned by the **Clubora Liquidity** wallet |
| V2 and growth reserve | 10% | 100,000,000 | locked until used | the 48-hour **TimelockController**: any use is a scheduled, public proposal |

Vesting is by contract: OpenZeppelin `VestingWallet` (a month = 365.25 / 12 days). There is no admin
and no early unlock; the beneficiary can only `release()` what has vested. The deployer keeps none:
the launch run checks that its $CLBR balance is 0.

## Liquidity at no cost: a single-sided pool

The USDC/$CLBR pool is a **Uniswap v4** pool on Elysium (fee 1%, tick spacing 200, no hooks). It opens
**single-sided**: the 10% liquidity bucket goes in as $CLBR only, in a concentrated range from just
above the start price up to 100 times it. **No USDC is needed.** As people buy $CLBR, the price moves
up into the range and the pool fills with USDC.
- The plan: `bun scripts/clbr-pool-plan.ts [--start 0.001] [--upper 100]` prints the `CLBR_POOL_*` values.
- Default start: 0.001 USDC per CLBR, range up to 0.1. The owner may change the start and the upper
  multiple before launch.
- The position NFT belongs to the Clubora Liquidity wallet.
- Rehearsed on the fork: the pool held 99,900,000 CLBR at the start. The rest of the bucket (planning
  margin) went to the liquidity wallet.

## Buyback and burn on Uniswap v4 (N-131)

BuybackBurn swaps through the **Universal Router already live on Elysium**
(`0xA13f7611115752DEB2B13813BDDE16A5073e4b45`, via Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3`).
It trades in the USDC/$CLBR v4 pool above (PoolManager `0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1`) and
burns everything it buys. Nothing waits for a V2 router.

The limits are the same as before:
- the 5% share;
- at most 10% of the USDC it holds per buy;
- at most one buy an hour;
- a minimum output on every buy. The keeper quotes by simulating the buy and allows 1% slippage.

The keeper picks only the amount and the minimum. The contract builds the swap, so the output always
comes back to it and is burned.

Tested on a fork of Elysium mainnet against the real router: 100 USDC bought 98,869 CLBR, which was
burned, and a second buy within the hour was refused.

The test chain 46630 has no Uniswap. Its BuybackBurn is the earlier V2-router version with a test pool
(N-125); check-deploy marks it as built from the earlier source.

## Addresses used on Elysium mainnet

`src/config/elysium-mainnet.ts`: USDC `0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65`, Universal Router,
Permit2, v4 PoolManager, v4 PositionManager `0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518`. These were
read from the chain on 2026-12-17, and the launch refuses any of them without code. **The owner
confirms the USDC address** (the 6-decimal "USDC" most Elysium v4 pools pair with) before launch.

Clubora is not affiliated with any club, league, team, player, tour or governing body.
