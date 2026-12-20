# Tier 1: the HIP-3 flagship board (V2)

**V2, not V1 (owner, 2026-12-17, N-129).** V1 is the Elysium launch: all ~300 markets, $CLBR, staking,
fee routing, buyback, promotion votes, fan leagues, the results oracle, the app and the alerts, with
no HIP-3 and no HYPE. This board ships in V2, a week later, once the owner has arranged route (a), a
dex owner's grant, or route (b), Kinetiq Launch, and the HYPE they cost. Until then everything below
is built and tested but switched off: `HIP3_ROUTE` is unset, so the worker starts no HyperCore part,
the API reports `tier1.live` false and the app shows the 15 flagships as "Flagship board coming in V2".
To switch it on in V2: set `HIP3_ROUTE` and `HL_DEX`, deploy (§3), and restart the worker and the API.

Source of truth: docs/spec (B§1, B§2, B§5, B§6, B§10, B§11 M5; O "Two tiers", "HIP-3 flagship board")
and SPEC_NOTES (N-030, N-063, N-067, N-069, N-070, N-073, N-077, N-120, N-123, N-129).

## 1. Every Tier 1 requirement and where it stands

| # | Requirement (spec) | Status | Where |
|---|---|---|---|
| 1 | Up to 15 flagship markets on HIP-3 (B scope; B§2 "DEPLOY.tier1MaxMarkets") | built | `src/hip3/config.ts` `hip3Plan` refuses more than 15 |
| 2 | The 15: Real Madrid, Barcelona, Man City, Liverpool, Arsenal, Man United, Bayern, Lakers, Warriors, Celtics, Cowboys, Chiefs, the NFL wildcard (Patriots, N-030/N-120), India, plus the most-traded tennis player (O "Two tiers") | built (tennis slot by volume, highest rated before any volume: N-120) | `src/markets/catalog.ts` `TIER1_BOARD`, `flagshipMarkets()` |
| 3 | Margin isolated only (B§6) | built | `registerAsset` `onlyIsolated: true`; orders `updateLeverage isCross: false` |
| 4 | Max leverage 3x (B§6) | built | `marginTableId` 3; orders refuse > 3x |
| 5 | OI cap per club $750k at launch (B§6) | built | `setOpenInterestCaps` in the deploy plan |
| 6 | OI cap raised 50%/month with no integrity flags and depth ≥ 3× cap (B§6) | built (rule; applied by the operator monthly, N-068) | `nextOiCap`, `bookDepthUsd` |
| 7 | Rate multiplier 0.25 (B§6, `setFundingMultipliers`) | built | `setFundingMultipliers` in the deploy plan |
| 8 | Oracle push every 3 s, unchanged value between results (B§1, B§6) | built (now in the worker, every asset every 3 s, per dex) | `src/oracle/hypercore.ts` `HcPusher`, worker part "hc pusher" |
| 9 | Per-update clamp ±15%, converging to the true value (B§5) | built | `HcPusher` steps ±15% toward the Form Price |
| 10 | The price is the Form Price from the same applied results as Tier 2 (B§1: one price-map feeds both pushers) | built | both pushers read `ApiData.truePrices()` |
| 11 | `haltTrading` only if a club is dissolved or expelled, settled at the last mark (B§6) | built | `HaltGuard`, `scripts/hc-halt.ts` |
| 12 | Deploy route (a) sub-deployer on an existing exchange or (b) our own exchange via Kinetiq Launch, whichever is ready first (B§2, B§11 M5) | built: both end with our wallet as a sub-deployer of one dex; `HIP3_ROUTE=sub\|launch`, dry run by default; waiting for a dex owner's grant (a) or the Launch stake (b) | `scripts/hip3-deploy.ts`, `scripts/hip3-check.ts` |
| 13 | `POST /v1/orders`: Tier 1 order built with our builder code; the user signs (B§10) | built; now also the margin transfer into the dex (`sendAsset`) and reduce-only closes | `src/orders/build.ts` |
| 14 | Builder fee 0.05%, staker tiers cut it (N-063, N-073) | built | `tier1BuilderFee` |
| 15 | Indexer for HyperCore: volume, supporter leaderboards (B§1 "indexer (HyperCore + Elysium)") | built (trades); Tier 1 positions per wallet added | worker part "hc indexer", `app.account` `tier1` |
| 16 | Monthly promotion into the next HIP-3 slot (B§2) | built (candidate, vote, slot plan) | `src/services/promotion.ts` |
| 17 | M5: Tier 1 first on testnet, then sub-deployer or Launch; 14-day soak (B§11) | V2 (N-129); soak measures built (N-070) | `docs/SOAK.md` |
| 18 | Alerts for HIP-3 push failures (owner, 2026-12-12; N-123) | built | `hip3-push-failing-<dex>`, `hip3-builder-low` (docs/alerts.md) |
| 19 | Web app: flagships trade on Hyperliquid with the builder code once live | built behind `tier1.live`; V1 shows "Flagship board coming in V2" | apps/web store, wallet helper `/hl` (N-123) |
| 20 | V1/V2 switch (N-129) | `HIP3_ROUTE` unset = off: no HyperCore part in the worker, no Tier 1 in the API | `hip3On` (src/config), worker, API server |

## 2. What Hyperliquid testnet needs (Hyperliquid docs, quoted)

| Fact | Quote | Page |
|---|---|---|
| Mainnet stake | "The staking requirement for mainnet will be 500k HYPE." | [HIP-3](https://hyperliquid.gitbook.io/hyperliquid-docs/hyperliquid-improvement-proposals-hips/hip-3-builder-deployed-perpetuals) |
| Testnet stake | not stated. Measured read-only on 2026-12-12: the last 15 testnet dexes were deployed by wallets with 0 to 100 HYPE delegated, several with 0 HYPE at all | testnet `perpDexs`, `delegatorSummary` |
| Free assets | "The first 3 assets deployed in any perp dex do not require auction participation." | HIP-3 |
| More assets | "a Dutch auction with the same hyperparameters (including frequency and minimum price) as the HIP-1 auction." Testnet `perpDeployAuctionStatus` on 2026-12-12: `currentGas` 500.0 HYPE | HIP-3; testnet info |
| Reserve deployments | "Deployers also get `7 + 0.2 * n_auction_deployments` reserve deployments that can be used at the current auction price, but bypassing the auction timer." (still paid at the auction price) | HIP-3 |
| Dex name | "Name of the perp dex (2-4 lowercase characters)" | [Deployer actions](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/hip-3-deployer-actions) |
| Margin per dex | "each perp dex features independent margining, order books, and deployer settings." | HIP-3 |
| Moving margin into a dex | `sendAsset`: "used to transfer tokens between different perp DEXs, spot balance, users, and/or sub-accounts. Use "" to specify the default USDC perp DEX" | [Exchange endpoint](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint) |
| Asset id | "Builder-deployed perps expect `100000 + perp_dex_index * 10000 + index_in_meta`." | [Asset IDs](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids) |
| Oracle cadence | "there must be at least 2.5 seconds between calls." "Deployers are expected to call setOracle every 3 seconds even with no changes." | Deployer actions |
| Oracle lists | "All lists of tuples should be lexographically sorted before signing." externalPerpPxs: "Must include all assets." | Deployer actions |
| Price limits | "All prices are clamped to 10x the start of day value. markPx moves are clamped to 1% from previous markPx." | Deployer actions |
| Stale marks | "Stale mark prices will be updated to the local mark price after 10 seconds of no updates." | Deployer actions |
| Builder fee cap | "Builder fees charged can be at most 0.1% on perps and 1% on spot." | [Builder codes](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes) |
| Builder balance | "The builder must have at least 100 USDC in perps account value" | Builder codes |
| Fee units | "f is the builder fee to charge in tenths of basis points. I.e. a value of 10 means 1 basis point." | Builder codes |
| Approval | "This action must be signed by the user's main wallet, not an agent/API wallet." | Builder codes |
| Faucet | "Users who have deposited on mainnet may then receive 1,000 mock USDC for testnet use: <https://app.hyperliquid-testnet.xyz/drip>" "you need to have deposited on mainnet with the same address." | [Testnet faucet](https://hyperliquid.gitbook.io/hyperliquid-docs/onboarding/testnet-faucet) |
| Mainnet deposit minimum | "The minimum deposit amount is 5 USDC." "If you send an amount less than this, it will not be credited and be lost forever." | [USDC (legacy bridge)](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/usdc) |
| Testnet HYPE | not stated (no faucet for it) | Testnet faucet |
| User-signed actions | `signatureChainId` "0x66eee", domain "HyperliquidSignTransaction"; `HyperliquidTransaction:SendAsset` and `:ApproveBuilderFee` types | Hyperliquid Python SDK `hyperliquid/utils/signing.py` |

## 3. The two routes (B§2, B§11 M5; N-123)

The spec has two routes and no third: Tier 1 goes "first on testnet, then via the sub-deployer route or
Launch", whichever is ready first. Deploying a dex of our own needs the HIP-3 stake; without it
Hyperliquid answers "Insufficient stake" (seen on testnet, 2026-12-16).

| | (a) Sub-deployer on an existing exchange | (b) Our own exchange via Kinetiq Launch |
|---|---|---|
| Who owns the dex | its current deployer | our Launch market (Kinetiq deploys it) |
| Stake | none of ours (the owner's) | 1,000 HYPE operator bond + a pool of at least 500K HYPE before the market can go live (testnet bond: 1 HYPE, Kinetiq guide) |
| What gives us control | the owner signs ONE `setSubDeployers` action adding our address | Kinetiq sets our sub-deployer address; "subsequent tickers on the same dex are deployer-driven through the sub deployer addresses you control" |
| Listings | the dex's first 3 assets are free; ours are free only if the dex has fewer than 3. Every other listing is bought at the deploy auction, paid by the wallet that sends `registerAsset` | Kinetiq registers the first asset; then the same as (a) |
| Setting | `HIP3_ROUTE=sub`, `HL_DEX=<their dex>` | `HIP3_ROUTE=launch`, `HL_DEX=<our Launch dex>` |

**The one action an owner signs (route a).** From the dex's deployer wallet, a `perpDeploy` action:

```json
{"type":"perpDeploy","setSubDeployers":{"dex":"<dex>","subDeployers":[
  {"variant":"registerAsset","user":"0x97b63dbb53ece397b95b572fa92fede95b0e2cca","allowed":true},
  {"variant":"setOracle","user":"0x97b63dbb53ece397b95b572fa92fede95b0e2cca","allowed":true},
  {"variant":"setOpenInterestCaps","user":"0x97b63dbb53ece397b95b572fa92fede95b0e2cca","allowed":true},
  {"variant":"setFundingMultipliers","user":"0x97b63dbb53ece397b95b572fa92fede95b0e2cca","allowed":true},
  {"variant":"haltTrading","user":"0x97b63dbb53ece397b95b572fa92fede95b0e2cca","allowed":true}]}}
```

`0x97b6…2cca` is `clubora-hl-deployer`: our sub-deployer, oracle pusher and builder address. Isolated
margin and 3x come with each `registerAsset` (`onlyIsolated`, margin table 3). `scripts/hip3-deploy.ts`
prints this action for the configured dex.

**Measured on testnet (2026-12-16, `perpDexs`):** 296 dexes. 149 have added a wallet other than the
owner as a sub-deployer, and 31 grant `registerAsset`, so the grant works. Most of these wallets
look like the owners' own operations wallets. No dex owner publicly offers to add outside teams; a
web search found no such offer. Kinetiq Launch is the closest thing to a service (onboarding by email).
Kinetiq's guide mentions testnet (1 HYPE bond, 1-day unwind) but publishes no testnet factory address.

**One oracle per dex.** Hyperliquid allows `setOracle` on a dex at most every 2.5 s, and
`externalPerpPxs` "Must include all assets". On a dex that already lists other markets, our pusher
and the owner's pusher would collide. So route (a) needs a dex whose only assets are our flagships:
a fresh dex from the owner, or one with no other listings. `scripts/hip3-check.ts` shows how many
assets the dex lists.

**Dry run:** `bun --env-file=.env scripts/hip3-deploy.ts --route sub --dex <name>` reads the dex,
prints the owner's action, the 17 actions we would send (15 listings, rate multipliers 0.25, OI
caps $750k), the free and auction listings and what is missing. It exits 2 until every grant is in
place. `--send` refuses until then.

**Wallets and balances (testnet).**
- `clubora-hl-deployer` is the sub-deployer, the oracle pusher and the builder address. It needs
  ≥ 100 USDC perps account value, plus HYPE for any listing past the dex's free three.
- `clubora-tester` trades through the wallet helper (testnet only).
- Testnet USDC comes from the faucet with the owner's wallet: 150 USDC to the deployer, 50 to the
  tester (2026-12-16).
- The oracle cadence is `HL_PUSH_INTERVAL_MS` (3,000, never under 2,500).
