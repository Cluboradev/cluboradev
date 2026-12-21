# Deploy runbook

Nothing here runs without the operator. Keys live in Foundry keystores (`cast wallet import`
asks for the password at a hidden prompt). No key or password goes into a file, an env var or chat.

## Mainnet launch (V1): one run, no waiting (N-130, N-131)

Launch day has **no timelock wait**. `contracts/script/DeployLaunch.s.sol` does all of the initial
setup from the deployer in one run, and hands ownership to the 48-hour timelock only at the end. The
48 hours (B§7) apply only to changes after launch.

| Step (one run) | What |
|---|---|
| 1 | `TimelockController`: exactly 48 hours (any other value is refused), administers itself |
| 2 | `CLBRToken`, 1,000,000,000. The buckets (docs/TOKEN.md): community 35% and team 15% go into `VestingWallet` contracts (no admin); treasury 20%, launch distribution 10%; the V2 and growth reserve 10% goes to the timelock |
| 3 | `CLBRStaking` (tiers 1,000 → 10%, 10,000 → 25%) and `PromotionVotes`, both owned by the timelock from birth; `BuybackBurn` (Universal Router, Permit2 and the v4 pool fixed); `FeeRouter` (80/10/5/5); `FanLeagues` |
| 4 | The USDC/$CLBR **Uniswap v4 pool**, opened single-sided with the 10% liquidity bucket ($CLBR only, no USDC). The position NFT is minted straight into **PositionLock**, which can never move it; its fees go to the treasury (N-134) |
| 5 | `ClubOracle` with signer A and signer B; `PerpEngine` proxy (fee recipient = FeeRouter from initialize); `LiquidityPool` (window keeper, open to public deposits at once); `setPool`, all markets, `setStaking` |
| 6 | `PerpEngine` ownership to the timelock. The script then reads back on chain that every wiring is in place, the timelock owns every owned contract, the buckets are right, and the deployer holds no role and no $CLBR. If anything is off, the run fails. |

The step-by-step scripts (`DeployTier2`, `DeployToken`) refuse mainnet. They stay for the test chains.

### Trading room grows with deposits

The market `LiquidityPool` is the counterparty for every Elysium position. It **opens for public
deposits at launch** and starts empty: Clubora does not seed it.
- A new position may add net exposure of at most 2% of the pool's value per club and 25% per sport (B§7).
- So **trading room grows with deposits**. With 100,000 USDC in the pool, one club can carry 2,000
  USDC of net exposure; with 1,000,000 USDC, it can carry 20,000.
- Until the first deposits arrive, opens that add exposure are refused, with the app's "exceeds the
  club exposure limit" message.

### Mainnet wallets (playbook): each one by name and job

Owner and admin wallets are **created by the owner in Rabby**. The automated services use **server
keystores** made at hidden prompts (`cast wallet new` / `cast wallet import --interactive`). Signer B's
keystore belongs to its own Linux user on cofer-server in week 1 (N-132) and moves to its own machine
in week 2. No key is ever in a file, an env var or chat.

| Wallet | Kind | Job | Setting |
|---|---|---|---|
| **Clubora Owner** | Rabby (owner) | Proposer, executor and canceller on the 48-hour timelock: schedules every change after launch (markets, parameters, upgrades, fee tiers, the monthly promotion vote, any use of the reserve) | `TIMELOCK_PROPOSER` (= `TIMELOCK_EXECUTOR`) |
| **Clubora Treasury** | Rabby (owner) | Receives the 20% treasury bucket and the 10% treasury share of fees | `CLBR_TREASURY` |
| **Clubora Operations** | Rabby (owner) | Receives the 80% operations and insurance reserve share of fees | `OPS_INSURANCE` |
| **Clubora Community** | Rabby (owner) | Beneficiary of the community and ecosystem vesting (35%, 36 months) | `CLBR_COMMUNITY` |
| **Clubora Team** | Rabby (owner) | Beneficiary of the team vesting (15%, 12-month cliff then 36 months) | `CLBR_TEAM` |
| **Clubora Distribution** | Rabby (owner) | Holds the 10% launch distribution | `CLBR_DISTRIBUTION` |
| **Clubora Liquidity** | Rabby (owner) | Receives what the pool range did not take (about 0.1% of the bucket); the position itself is in PositionLock | `CLBR_LIQUIDITY` |
| `clubora-mainnet-deployer` | fresh keystore on the Mac (`bun scripts/keystore-new.ts clubora-mainnet-deployer`), used once; not the testnet `clubora-deployer` | Runs the launch, then holds no role and no $CLBR (gas only) | the broadcasting account |
| `clubora-signer-a` | server keystore, cofer-server | Oracle signer A (signs every price, hold and lock) | `ORACLE_SIGNER_A` |
| `clubora-signer-b` | keystore of its own Linux user, **cofer-server in week 1** (N-132), its own machine from week 2 (N-093) | Oracle signer B, the second signature | `ORACLE_SIGNER_B` |
| `clubora-pusher` | server keystore, cofer-server | Sends the signed posts, holds and locks (no on-chain role, gas only) | `ELY_PUSHER_KEYSTORE` |
| `clubora-window-keeper` | server keystore, cofer-server | Opens live-result windows, sends the daily fee split, runs the hourly buyback | `WINDOW_KEEPER`, `BUYBACK_KEEPER` |
| `clubora-liquidator` | server keystore, cofer-server | Liquidates positions past maintenance (no on-chain role, gas only) | `LIQUIDATOR_KEYSTORE` |

V2 only (HIP-3, N-129): `clubora-hl-deployer` and the HyperCore oracle updater. Neither is used in V1.
The deploy refuses a deployer that doubles as any role key.

### Costs: HYPE for gas on 99901, the only unavoidable cost

No USDC is needed:
- the $CLBR pool is single-sided;
- the market pool fills from public deposits;
- every bucket is minted.

The only cost is HYPE for gas. The estimates below come from the fork rehearsal on 2026-12-17 (live gas
price 0.50 gwei) and from one week of testnet activity: about 46 price posts and 25 locks a day, at
about 80,000 gas each. The "send" column allows roughly three times the gas price, or two months of
running.

| Wallet | Measured | Per month (estimate) | Send |
|---|---|---|---|
| `clubora-mainnet-deployer` | 28,301,705 gas = 0.0142 HYPE (the whole launch, 34 transactions) | none | **0.05 HYPE** |
| `clubora-pusher` | 80,482 gas a post | busy weekends of up to 450 posts, holds and locks a day: about 0.55 HYPE | **1.2 HYPE** |
| `clubora-window-keeper` | about 450,000 gas for a split plus a buyback | hourly buybacks, the daily split, windows: about 0.11 HYPE | **0.25 HYPE** |
| `clubora-liquidator` | about 150,000 gas a liquidation | depends on the market: about 0.03 HYPE | **0.1 HYPE** |
| Clubora Owner (Rabby) | about 57,000 gas to schedule, about 60,000 to execute | the monthly promotion vote plus changes: under 0.001 HYPE | **0.01 HYPE** |
| Clubora Community / Team (Rabby) | about 60,000 gas a `release()` | when claiming | **0.005 HYPE each** |
| Treasury, Operations, Distribution, Liquidity (Rabby) | token transfers only | when used | **0.005 HYPE each** |
| `clubora-signer-a`, `clubora-signer-b` | sign only, never send | none | **0** |

**Total to send before launch: about 1.65 HYPE.** On mainnet, set `ALERT_MIN_GAS=0.1`, so the worker's
`gas-low-<wallet>` alert warns about five days before the pusher runs dry.

### Inputs (public addresses only, in `contracts/.env`, filled in by the operator)

- Roles: `ORACLE_SIGNER_A`, `ORACLE_SIGNER_B`, `TIMELOCK_PROPOSER`, `WINDOW_KEEPER`, `BUYBACK_KEEPER`,
  `CLBR_TREASURY`, `OPS_INSURANCE`, `CLBR_COMMUNITY`, `CLBR_TEAM`, `CLBR_DISTRIBUTION`, `CLBR_LIQUIDITY`.
- Uniswap and USDC on Elysium (`src/config/elysium-mainnet.ts`):
  - `USDC_ADDRESS=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65`: confirmed by the owner (N-132). Source: the USDC of
    Bitquery's Elysium token list; on chain (read 2026-12-17) symbol and name "USDC", 6 decimals, chain 99901.
  - `SWAP_ROUTER=0xA13f7611115752DEB2B13813BDDE16A5073e4b45`
  - `PERMIT2=0x000000000022D473030F116dDEE9F6B43aC78BA3`
  - `POOL_MANAGER=0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1`
  - `POSITION_MANAGER=0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518`
- The pool plan: the `CLBR_POOL_*` lines from `bun scripts/clbr-pool-plan.ts`.
- Fee tiers: `STAKING_TIER_MIN=1000000000000000000000,10000000000000000000000`,
  `STAKING_TIER_DISCOUNT_BPS=1000,2500`.
- Optional: `TIMELOCK_EXECUTOR`, `MAINTENANCE_BPS`, `MAX_FUNDING_PER_DAY_1E18`.

### 1. Rehearsal on a local fork of 99901 (sends nothing)

```
cd contracts && forge build && cd .. && bun scripts/rehearse-mainnet.ts
```

The rehearsal forks Elysium mainnet with anvil and runs `DeployLaunch` with `CONFIRM_MAINNET=99901`,
the real 48 hours, the real USDC and the live Uniswap v4. Then, with the clock unchanged:
- check-deploy runs on the result;
- it checks the buckets and the pool;
- it checks that the deployer holds nothing;
- launch day runs at once: first prices from both signers, an LP deposit, a stake (25% fee cut), a fan
  league, a trade with its fee in the FeeRouter, the fee split, and a buyback through the real
  Universal Router, burned;
- a change scheduled after launch is refused until 48 hours have passed;
- it prints the gas each wallet used.

Last run, 2026-12-17: **PASS, 21 checks**. The deploy was 34 transactions, all succeeded; check-deploy
gave 51 PASS and 0 FAIL; the buyback bought 98,869 CLBR for 100 USDC and burned it.

### 2. Keyless dry run against mainnet (the operator, sends nothing)

```
cd contracts && source .env
CONFIRM_MAINNET=99901 forge script script/DeployLaunch.s.sol --tc DeployLaunch \
  --rpc-url elysium_mainnet --sender <clubora-mainnet-deployer address>
```

This prints the gas estimate. Check that the deployer holds more than that.

### 3. The launch (the operator only, on the owner's go-ahead)

```
cd contracts && source .env
CONFIRM_MAINNET=99901 forge script script/DeployLaunch.s.sol --tc DeployLaunch \
  --rpc-url elysium_mainnet --account clubora-mainnet-deployer --broadcast
```

The keystore password goes in at the hidden prompt. Then:
- write `contracts/deployments/99901.json` from the launch run:
  `bun --env-file=contracts/.env scripts/deploy-record.ts 99901`;
- run `bun scripts/check-deploy.ts contracts/deployments/99901.json`;
- verify on Sourcify: `bun scripts/verify-sourcify.ts 99901` (every contract the launch created; the
  result goes into the record);
- bring the services up on the server (`deploy/cofer/`, docs/HOSTING.md): one command,
  `SIGNERS_SAME_HOST=week1 bash deploy/cofer/up.sh mainnet <release>` in week 1. Trading is open at once.

The whole day, box by box: docs/LAUNCH-DAY.md.

### After launch: every change waits 48 hours

The Clubora Owner wallet (Rabby) schedules each change on the timelock, for example new markets,
parameters, an upgrade, fee tiers, the monthly promotion vote (`PromotionVotes.open`, scheduled at
least 48 hours before the month's round), or any use of the reserve. The executor role executes it
after 48 hours.

### Alerts on mainnet

Mainnet alerts go to the **same "Alert Test" group** (playbook 06b); no new group. Every post's chain
line reads `MAINNET 99901`. Transaction links use `ALERT_EXPLORER_URL=https://elysium.kinetiq.xyz`,
the explorer the chain registry lists for 99901 (ethereum-lists `eip155-99901`, EIP-3091 links
`/tx/<hash>`). `scripts/services-env.ts` writes it. Its pages sit behind a browser check, so open one
link once in a browser after launch. The oracle alerts (N-132):
- `signer-disagree-<club>`: signer B refused a price signer A signed, raised the first time.
- `oracle-post-unusual-<tx>`: a post, hold or lock sent by any wallet but the pusher.
- `price-move-capped-<club>`: a post capped at the 15% move limit.

### Oracle signers in week 1: both on cofer-server (owner decision N-132)

The spec asks for the two oracle keys on two machines (B§5, N-093). For V1 week 1 the owner accepts one
machine, cofer-server, kept as separate as one machine allows:

| | Signer A | Signer B |
|---|---|---|
| Linux user | `clubora` (home `/srv/clubora`, 750) | `clubora-signer-b` (home `/srv/clubora-signer-b`, 700) |
| Keystore | `/srv/clubora/.foundry/keystores/clubora-signer-a` | `/srv/clubora-signer-b/keystore.json` |
| Password | its own, typed at the worker's hidden prompt | a different one, typed at signer B's hidden prompt |
| Process | inside the worker (`clubora-mainnet-worker`) | its own service (`clubora-mainnet-signer-b`, run as its user) |
| Reach | none: it signs in process | 127.0.0.1:8798 only; a firewall rule (nft table `clubora_signer_b`) drops connections from every user but `clubora` and root; each request carries the HMAC of a shared secret |

Neither user can read the other's keystore; the box and the bring-up check this and stop if not. Signer
B keeps its own policy checks, so it refuses any price, hold or lock the contract would refuse. On chain
the limits are as built: a post moves a price by at most ±15% (`MAX_MOVE_PCT`), at most one post per club
every 10 minutes on mainnet (`MIN_POST_INTERVAL` 600, checked by the deploy and by signer B at start).

Steps:
1. `box-signer-b-week1.sh <release>` (once, before the launch) makes the user, the bundle, the secret and
   signer B's key at a hidden prompt, and prints its address for `ORACLE_SIGNER_B`.
2. Bring-up with the explicit flag: `SIGNERS_SAME_HOST=week1 bash up.sh mainnet <release>`. Signer B starts
   first; type its password in its session; then the API, web and worker start. Without the flag, up.sh
   still refuses a signer B on this server: the check stays for later.

### Moving signer B (week 2, V2 list): one command

ClubOracle's signers are fixed at deployment (`immutable`). So the cleaner move keeps signer B's
**address**: there is no on-chain change, no 48-hour wait, and the oracle and engine stay as they are.
A new key would mean a new ClubOracle, with the engine's oracle changed through the timelock. From the Mac (the box
runs as root on cofer-server, from root's own folder):
```
cd ~/clubora && scp -q deploy/cofer/move-signer-b.sh cofer-server:/root/move-signer-b.sh && ssh -t cofer-server 'bash /root/move-signer-b.sh <user@new-host>'
```
On the new machine, `<user>` runs signer B and only cofer-server's root reaches it, for the move (the box prints the
key line; remove it after). The worker's user gets no login there: only a tunnel-only account, `clubora-tunnel`,
whose key line allows nothing but the forward to signer B's port (the box prints the exact line).
It refuses if the host is this server. It then:
1. copies the encrypted keystore, the service bundle and the secret, and checks each fingerprint there;
2. starts signer B there (type its password there);
3. switches the worker's 127.0.0.1:8798 from the local signer B to an SSH tunnel to the new machine, so
   the worker's settings do not change;
4. after one signed post through the new machine, and your `YES`, shreds the local keystore and secret.

From then on, run up.sh without `SIGNERS_SAME_HOST`.

### Geo-block on mainnet (B§8, N-119, N-130)

Cloudflare sits in front of the web app and the API (proxied DNS records; nginx on the server answers
only Cloudflare's addresses, docs/HOSTING.md). Cloudflare sets `CF-IPCountry` on every request and overwrites any value a client sends.
- The backend runs with `GEO_COUNTRY_HEADER=cf-ipcountry`.
- The API then refuses every order from the US, GB, IN and `GEO_BLOCKED` (451), and every order that
  arrives without the header (it bypassed the edge).
- A Cloudflare WAF rule also blocks those countries for the whole site.
- The exact steps are in docs/HOSTING.md. After setup, the geo-block check there must PASS.

## Tier 2 on Elysium, test chains (M3)

Contracts: `ClubOracle` (two signer keys), `PerpEngine` (UUPS proxy, owner = 48-hour
`TimelockController` on mainnet; the script refuses any other mainnet delay), `LiquidityPool`. The script lists the 280 markets in `script/markets.json`
(regenerate with `bun src/markets/catalog.ts`).

### Inputs (public addresses only, in `contracts/.env`, which you fill in yourself)

| Variable | Meaning |
|---|---|
| `ELYSIUM_TESTNET_RPC_URL` / `ELYSIUM_MAINNET_RPC_URL` | RPC endpoints |
| `ORACLE_SIGNER_A`, `ORACLE_SIGNER_B` | addresses of the two oracle signer keys (B§7) |
| `TIMELOCK_PROPOSER` | one owner wallet (the project owner) that schedules upgrades and parameter changes; also executor and canceller; every change waits 48 hours on mainnet |
| `TIMELOCK_EXECUTOR` | executor (defaults to the proposer) |
| `FEE_RECIPIENT` | FeeRouter (M6), or the treasury until FeeRouter is deployed |
| `WINDOW_KEEPER` | backend address that opens live-result windows |
| `USDC_ADDRESS` | USDC on Elysium (required on mainnet; on testnet a test token is deployed if empty) |
| `MAINTENANCE_BPS`, `MAX_FUNDING_PER_DAY_1E18` | optional (defaults 1500 = 15%, at least 1500, and 1e15 = 0.1%/day; N-039, N-040, N-135) |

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

### Mainnet

Not with this script: it refuses 99901. Mainnet is the one-run launch above (`DeployLaunch`).

After deployment, record the printed addresses in the backend `.env` (`ELYSIUM_ORACLE`,
`ELYSIUM_ENGINE`, `ELYSIUM_POOL`, `ELYSIUM_USDC`).

## Tier 1 on HyperCore (M5): V2

V1 is the Elysium launch and runs with `HIP3_ROUTE` unset (HIP-3 off, N-129). This section is for V2.

Two routes (B§2), whichever is ready first, set by `HIP3_ROUTE`: `sub` (a) sub-deployer on an existing
exchange, `launch` (b) our own exchange via Kinetiq Launch. Either way the dex's owner (route a) or
Kinetiq (route b) adds our `clubora-hl-deployer` address as a sub-deployer (docs/HIP3.md §3). Dry run,
sends nothing, exits 2 until every grant is in place:

```
bun --env-file=.env scripts/hip3-deploy.ts --route sub --dex <name>
bun --env-file=.env scripts/hip3-check.ts --dex <name>
```

### Testnet

```
bun --env-file=.env scripts/hip3-deploy.ts --route sub --dex <name> --send     # key at the hidden prompt
```

### Mainnet: operator only, once the dex owner has added us (a) or after the Launch stake (b: 1,000 HYPE bond + ≥ 500K HYPE pool before fund())

```
CONFIRM_MAINNET=hyperliquid bun --env-file=.env scripts/hip3-deploy.ts --route <sub|launch> --dex <name> --send --mainnet
```

Then set `HIP3_ROUTE`, `HL_DEX` and `HL_ORACLE_UPDATER_KEYSTORE` in `.env` and restart the worker: its "hc pusher"
and "hc indexer" parts read the deployment record `contracts/deployments/hl-<network>.json` written by
`scripts/hip3-deploy.ts --send` (dex, coin and asset id per club; the builder address, builder fee base
0.05% cut by staking tiers, N-063). The API reads the same record. Details: docs/HIP3.md.
Halts: `bun scripts/hc-halt.ts <clubId> <dissolved|expelled>`.

## $CLBR suite on Elysium, test chains (M6)

Inputs: `USDC_ADDRESS`, `ELYSIUM_ENGINE`, `CLBR_TREASURY`, `CLBR_SUPPLY`, `OPS_INSURANCE`,
`SWAP_ROUTER`, `BUYBACK_KEEPER`, `STAKING_TIER_MIN`,
`STAKING_TIER_DISCOUNT_BPS` (comma lists, at most 8 tiers). CLBRStaking and PromotionVotes are
owned by the engine's owner, which the script requires to be the TimelockController (N-111).

```
forge script script/DeployToken.s.sol --tc DeployToken --rpc-url elysium_testnet --account clubora-deployer --broadcast
```

Test chains only (mainnet: `DeployLaunch` above, which wires the engine before the handover). The
script prints two calls for the engine (`setStaking`, and `setParams` with fee recipient =
FeeRouter). On the test chains the timelock has no delay, so `scripts/timelock-wire.ts` schedules and
executes them at once. Then set `CLBR_STAKING` and `FAN_LEAGUES` in the backend `.env`.

## Monthly promotion (M6)

1. On the 1st: `candidate()` (src/services/promotion.ts) gives the top Tier-2 market by 30-day volume.
2. The promotion admin opens the PromotionVotes round for it (on chain).
3. After it ends: `finalize`, then `record()` writes the `promotions` row (vote %, auction price).
4. If it passed: `slotPlan()` gives the registerAsset action for the next HIP-3 slot. You buy it
   at the deploy auction, then `markListed()` sets the club to Tier 1.
