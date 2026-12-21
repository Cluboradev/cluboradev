<div align="center">

# Clubora

**Results-only perpetual markets on sports clubs, priced by an open rating that anyone can recompute.**

[![CI](https://github.com/Cluboradev/cluboradev/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Cluboradev/cluboradev/actions/workflows/ci.yml)
[![Security](https://github.com/Cluboradev/cluboradev/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/Cluboradev/cluboradev/actions/workflows/security.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Network: Elysium](https://img.shields.io/badge/network-Elysium-6f42c1.svg)](#roadmap)
[![Status: testnet live, mainnet pending](https://img.shields.io/badge/status-testnet%20live%2C%20mainnet%20pending-orange.svg)](https://testnet.myclubora.org)

[Site](https://myclubora.org) · [Testnet app](https://testnet.myclubora.org) · [Security](SECURITY.md) · [Token](docs/TOKEN.md) · [Changelog](CHANGELOG.md)

</div>

---

## Contents

- [Overview](#overview)
- [How the Form Price works](#how-the-form-price-works)
- [Architecture](#architecture)
- [Contracts](#contracts)
- [Token](#token)
- [Security](#security)
- [Roadmap](#roadmap)
- [Repository layout](#repository-layout)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Links](#links)

## Overview

Clubora lets people take a long or short view on how a sports club is doing, measured only by the
results it gets on the field.

Every club, team or player has a **rating** that moves after each confirmed result, the same way a
chess rating moves after each game. The rating is turned into a single number, the **Form Price**,
and that number is posted on chain. Traders open leveraged long or short positions on the Form
Price, paid and settled in USDC. There is no order book driven by news, no team statistics and no
opinion in the price: only wins, draws, losses and their margins.

What makes it different:

- **Results only.** The price changes when a match ends and the result is confirmed by independent
  sources. Nothing else moves it.
- **Recomputable.** The rating rules, the price formula and the historical data are in this
  repository. Anyone can replay the history and arrive at the same price.
- **Fair around kickoff.** A club is locked from kickoff until its result is applied, so nobody can
  trade on a score they already know.
- **Limits on chain.** Every price post needs two independent signatures, and the oracle contract
  itself refuses any move larger than 15% per post.

Coverage at launch is about 280 markets across five sports: 96 football clubs from the five largest
European leagues, all 32 NFL teams, all 30 NBA teams, the ATP and WTA top 50, the 10 IPL franchises
and the 12 full-member cricket nations.

## How the Form Price works

### 1. The rating

Each entity starts at a rating of **1500**. After every confirmed result its rating moves by an Elo
style update:

```
R_new = R_old + K · M · (S − E)
```

- `S` is the actual score (1 for a win, 0.5 for a draw, 0 for a loss).
- `E` is the expected score from the rating gap, with a home advantage added where the sport has one.
- `K` sets how fast ratings move, and `M` scales the update by the margin of victory.

Each sport has its own tuned rules, all listed in [`src/spec/params.ts`](src/spec/params.ts) and
implemented in [`src/elo/`](src/elo):

| Sport | K | Home advantage | Margin rule | Off-season |
| --- | --- | --- | --- | --- |
| Football | 20 league, 25 cup | 65 | 1 up to a 1-goal margin, 1.5 at 2, (11 + d) / 8 from 3 | 10% back toward 1500 each July |
| NFL | 20 | 48 | ln(\|PD\| + 1) · 2.2 / (ΔElo · 0.001 + 2.2) | one third back toward 1505 |
| NBA | 20 | 100 | (MOV + 3)^0.8 / (7.5 + 0.006 · ΔElo) | one quarter back toward 1505 |
| Tennis | 250 / (n + 5)^0.4 | none | set bonus up to 0.2; overall and surface ratings blended 50/50 | none |
| Cricket | 24 | 50 | 1 + 0.5 · min(margin, 1), runs / 50 or wickets / 10 | none |

Ratings are seeded by replaying at least ten seasons of history before the first price is posted.
The history files are in [`data/history/`](data/history).

### 2. From rating to price

The rating `R` is mapped to the Form Price with one formula:

$$
\text{FormPrice} = 100 \cdot e^{(R - 1500)/S}
$$

A club at the starting rating of 1500 has a Form Price of exactly 100. Every `S` rating points above
1500 multiplies the price by e (about 2.72). The scale `S` is set per sport so that a typical result
moves the price by a similar, predictable amount:

| Sport | Scale S | Typical move per result |
| --- | --- | --- |
| Football | 200 | about 5% |
| NFL | 400 | about 6% |
| NBA | 500 | about 2% |
| Tennis | 400 | about 4% |
| Cricket | 300 | about 4% |

Example: a football club rated 1600 has a Form Price of 100 · e^(100 / 200) ≈ 164.87. A change to a
sport's scale is announced at least 14 days ahead.

### 3. The three-source result quorum

A result is never taken from one place. Each sport is read from **at least three independent public
sources**, and a result is accepted only when **two of the three agree** on it. After the quorum is
reached the worker waits a **10-minute confirmation window** before applying it, so late corrections
are caught. If the sources disagree, the club is put on **HOLD** on chain (its trading pauses) and
the team is alerted. The code is in [`src/quorum/`](src/quorum) and
[`src/confirm/`](src/confirm).

### 4. The ±15% clamp

No single update can move a Form Price by more than **15%**. The clamp is applied twice: by the price
map in the worker, and again by the `ClubOracle` contract, which refuses any post more than 15% from
the club's last price. A bigger move (rare, after a surprising result) is reached in steps, one post
interval apart. On mainnet the post interval is **10 minutes**, so even both signing keys together
cannot move a club more than 15% in 10 minutes.

### 5. Match locks and queued closes

From the scheduled kickoff until the result is applied and the price has caught up, the club is
**locked**:

- no new positions can be opened on it;
- a close asked for during the lock is **queued** and settles at the post-result price;
- liquidations keep working throughout.

A lock lasts at most six days. Locks fail closed: they are released by the worker once the price has
converged, never by a timer, so an outage keeps a club locked rather than reopening it at a stale
price.

## Architecture

```mermaid
flowchart TB
    subgraph Sources["Results sources (3+ per sport)"]
        S1[Source A]
        S2[Source B]
        S3[Source C]
    end

    subgraph Worker["Worker"]
        ING[Ingest]
        Q[Quorum 2 of 3<br/>+ 10 min confirm]
        ELO[Rating engine]
        PM[Price map<br/>FormPrice, ±15% clamp]
        ML[Match locks]
        KEEP[Keepers<br/>liquidator, windows,<br/>fee split, buyback]
    end

    subgraph Signers["Oracle signers"]
        SA[Signer A]
        SB[Signer B<br/>separate service,<br/>checks the chain]
    end

    subgraph Chain["Elysium contracts"]
        OR[ClubOracle]
        PE[PerpEngine]
        LP[LiquidityPool]
        TK[CLBR suite<br/>token, staking,<br/>fee router, buyback]
        TL[Timelock 48 h]
    end

    IDX[Indexer]
    DB[(Postgres + Timescale)]
    API[API<br/>Hono + tRPC]
    APP[Web app]
    AL[Alerts<br/>team Telegram]

    S1 & S2 & S3 --> ING --> Q --> ELO --> PM
    PM --> SA --> SB
    ML --> SA
    SB -->|two signatures| OR
    OR --> PE
    PE <--> LP
    PE --> TK
    TL -. owns .-> PE
    KEEP --> PE
    Chain --> IDX --> DB
    ELO --> DB
    DB --> API --> APP
    APP -->|user signs in wallet| PE
    Worker --> AL
    API --> AL
```

**Walkthrough**

1. **Ingest.** The worker polls at least three independent results sources for every sport and
   matches each game to one fixture id ([`src/ingest/`](src/ingest), [`src/registry/`](src/registry)).
2. **Quorum and confirmation.** A result is accepted when two of three sources agree, then held for
   10 minutes before it is applied. A disagreement puts the club on HOLD.
3. **Rating and price.** The rating engine updates the club's rating, and the price map turns it into
   a Form Price with the ±15% clamp ([`src/elo/`](src/elo), [`src/price/`](src/price)).
4. **Two signatures.** Signer A signs every price post, hold and match lock. Signer B runs as its own
   service with its own key, checks each request against the chain, and adds the second signature
   ([`src/signer/`](src/signer)). The pusher wallet only pays gas; it has no role on chain.
5. **On chain.** `ClubOracle` checks both signatures and its own limits, and `PerpEngine` reads the
   price for opens, closes and liquidations. The `LiquidityPool` is the counterparty to every trade.
6. **Keepers.** The worker also runs the liquidator, opens and closes result windows, settles queued
   closes and withdrawals, sends the daily fee split and runs the hourly buyback
   ([`src/keepers/`](src/keepers)).
7. **Index and serve.** The indexer reads contract events into Postgres. The API serves prices,
   history, positions and unsigned orders to the web app; every trade is signed by the user in their
   own wallet ([`src/indexer/`](src/indexer), [`src/api/`](src/api)).
8. **Alerts.** The worker and the API post error and risk alerts to the team, for example a stalled
   worker, a signer disagreement, a capped move, low gas or low pool cash
   ([`docs/alerts.md`](docs/alerts.md)).

The web app is served at [testnet.myclubora.org](https://testnet.myclubora.org). Its source is not
part of this repository.

## Contracts

All contracts are in [`contracts/src`](contracts/src) and are built and tested with Foundry. The
addresses below are the live testnet deployment on chain **46630** (a test-only chain with a test
USDC). Tier 2 (oracle, engine, pool, timelock) was redeployed on 2026-12-21 from commit `91c9672` with the
pool fixes of that day (N-133, N-135, N-136: deposits at the marked value, withdrawals queued during a match
lock and paid only when no match with exposure is under way, 15% maintenance margin); the token suite is from tag `v0.4.0-testnet`, and BuybackBurn and FeeRouter from the
2026-12-12 redeploy (N-125). Every contract is verified on Sourcify with an exact match.
The full record is [`contracts/deployments/46630.json`](contracts/deployments/46630.json).

> **Source tag for the testnet build.** The token suite and the test USDC were built and verified from tag
> [`v0.4.0-testnet`](https://github.com/Cluboradev/cluboradev/tree/v0.4.0-testnet), whose Solidity files
> still carried `UNLICENSED` SPDX headers. The source now carries MIT headers. A header is a comment,
> so the executable code is unchanged; only the metadata hash at the end of the bytecode differs.
> Their Sourcify links therefore show the tagged source. The 2026-12-21 Tier 2 and PositionLock are built
> from the MIT source, like mainnet.

| Contract | What it does | Testnet address (46630) |
| --- | --- | --- |
| `ClubOracle` | Stores each club's Form Price, holds and match locks; needs two signatures and enforces the 15% move limit and the post interval | [`0x9245…6deb`](https://repo.sourcify.dev/46630/0x924510c1ff8cf344d5bce16db84fdad67d896deb) |
| `PerpEngine` (proxy) | Opens, closes and liquidates leveraged positions (up to 2x), queues closes during locks; owned by the timelock | [`0x69ac…3bcd`](https://repo.sourcify.dev/46630/0x69ac10626b73dd8f4e6bc7008360f0bde5b63bcd) |
| `PerpEngine` (implementation) | The logic behind the proxy; upgrades go through the timelock | [`0x85b7…a0c0`](https://repo.sourcify.dev/46630/0x85b799f50b5a4107978c3625e399dc37f67aa0c0) |
| `LiquidityPool` | Holds the USDC that backs every trade; LP shares, result windows and queued withdrawals | [`0x7a11…02de`](https://repo.sourcify.dev/46630/0x7a118e92abc465ed2a2cd2285d216d3d4e0d02de) |
| `TimelockController` | Owns the engine, staking and votes; every change is a scheduled, public proposal (48 hours on mainnet) | [`0xb25c…2e07`](https://repo.sourcify.dev/46630/0xb25ccb81a5f33ac4cd5fa45b205ae9da19f42e07) |
| `CLBRToken` | The $CLBR token: fixed supply, no mint function, holders can burn | [`0x1120…6abf`](https://repo.sourcify.dev/46630/0x1120d9c06587d8ae7b1b68cbd06197db3e436abf) |
| `CLBRStaking` | Staking for fee tiers and the USDC staker rebate; 7-day lock after each stake | [`0xec37…eb56`](https://repo.sourcify.dev/46630/0xec37cbe1972ecf808e9a6dc308d0773d05a8eb56) |
| `FeeRouter` | Splits trading fees 80 / 10 / 5 / 5 once a day | [`0xa565…3966`](https://repo.sourcify.dev/46630/0xa56523eb958f9f90a91a4e640fdfe0186bbd3966) |
| `BuybackBurn` | Buys $CLBR with its USDC share and burns all of it, within hourly limits | [`0xe0c6…8c47`](https://repo.sourcify.dev/46630/0xe0c60b3f1b2a72b082f17dc8a88bd37cc04b8c47) |
| `PromotionVotes` | Each month, stakers vote on moving the top market by 30-day volume up to the flagship board (V2) | [`0x3ef2…f8d4`](https://repo.sourcify.dev/46630/0x3ef2f6e95453424e394b1a0389bdd960ae88f8d4) |
| `FanLeagues` | Private leagues among stakers, joined by a signed invite, ranked by season PnL | [`0x0bcf…08c`](https://repo.sourcify.dev/46630/0x0bcf94702ba7b09a5c98e52beab163a5a948b08c) |
| `USDC` (test token) | The test USDC used on 46630 only | [`0xf687…1fb6`](https://repo.sourcify.dev/46630/0xf68756ec57e91d4811fed44d946e14c0e4071fb6) |
| `PositionLock` | Holds a pool position for good (no owner, no way out); on mainnet the USDC/$CLBR Uniswap v4 position, here a test position NFT, as 46630 has no Uniswap | [`0x4f63…ddc5`](https://repo.sourcify.dev/46630/0x4f630ac232fece7cbc55483ae4d262c5ad39ddc5) |

To compare what is live with your own build (read-only, no key). It checks that the executable code
is identical, and accepts the metadata difference from the tag named in the record:

```bash
bun scripts/check-deploy.ts contracts/deployments/46630.json
```

Mainnet (Elysium, chain 99901) is not deployed yet. It is deployed in one run by
[`contracts/script/DeployLaunch.s.sol`](contracts/script/DeployLaunch.s.sol), which enforces the
48-hour timelock, the 10-minute post interval and the token allocation below.

## Token

**$CLBR** gives access and a say in Clubora: lower trading fees, promotion votes and fan leagues. A
share of trading fees is returned to stakers as a USDC rebate. **Not an investment, no promised
return.** Full details: [`docs/TOKEN.md`](docs/TOKEN.md).

| Item | Value |
| --- | --- |
| Name / symbol / decimals | Clubora / CLBR / 18 |
| Total supply | 1,000,000,000 CLBR, minted once at launch |
| Later minting | None (there is no mint function) |
| Upgradeability | None |

### Allocation

| Bucket | Share | CLBR | Unlock |
| --- | --- | --- | --- |
| Community and ecosystem | 35% | 350,000,000 | Linear over 36 months from launch (vesting contract) |
| Treasury | 20% | 200,000,000 | At launch |
| Team | 15% | 150,000,000 | 12-month cliff, then linear over 36 months (vesting contract) |
| Launch distribution | 10% | 100,000,000 | At launch |
| Liquidity | 10% | 100,000,000 | At launch, in a single-sided USDC/$CLBR Uniswap v4 pool |
| V2 and growth reserve | 10% | 100,000,000 | Held by the 48-hour timelock; any use is a public proposal |

Vesting uses OpenZeppelin `VestingWallet`, with no admin and no early unlock. The deployer keeps no
$CLBR; the launch run checks that its balance is zero.

### Fee tiers

The opening fee is **0.08%** of the position size. Staking $CLBR lowers it:

| Staked | Opening fee discount |
| --- | --- |
| 1,000 CLBR | 10% off |
| 10,000 CLBR | 25% off |

### Fee split

Trading fees are collected in USDC and split once a day by `FeeRouter`:

| Share | Goes to |
| --- | --- |
| 80% | Operations and insurance reserve |
| 10% | Treasury |
| 5% | Staker rebate (USDC, pro rata to stake) |
| 5% | Buyback and burn |

### Buyback and burn

`BuybackBurn` uses its 5% share to buy $CLBR in the USDC/$CLBR Uniswap v4 pool on Elysium and burns
everything it buys. It spends at most 10% of the USDC it holds per buy, buys at most once an hour and
sets a minimum output on every buy. The keeper only chooses the amount and the minimum; the contract
builds the swap itself, so the tokens always come back to it and are burned.

## Security

Security is built in layers, so that no single key, server or source can move a price on its own.
The full policy, scope and review notes are in [**SECURITY.md**](SECURITY.md).

- **Two signers.** Every price post, hold and match lock needs two signatures. Signer A runs in the
  worker; signer B is a separate service with its own key that checks each request against the chain
  before it signs, and never overrides a disagreement. **In week 1 after launch both signers run on
  one server** (cofer-server), as two separate Linux users; **from week 2 signer B moves to its own
  machine** (SECURITY.md).
- **One owner wallet.** The timelock's proposer is one owner wallet (the project owner), not a
  multisig. Every change it schedules is public on chain at once, waits the 48 hours below, and raises an alert
  to the team the minute it is scheduled.
- **On-chain limits.** `ClubOracle` refuses any post more than 15% from the last price, or sooner than
  the post interval (10 minutes on mainnet). These limits hold whoever signs.
- **48-hour timelock.** The engine, staking, votes and the growth reserve are owned by a
  `TimelockController` with a 48-hour delay on mainnet, enforced by the deploy script. Any change is
  public for two days before it can take effect. (On the test chain the delay is zero so changes can
  be tried quickly.)
- **Match locks that fail closed.** An outage keeps a club locked; it never reopens at an old price.
- **Alerts.** More than twenty checks cover the worker, both signers, the pusher, keepers, the pool,
  gas, results and the API, and post to the team's alert group, including an alert for any oracle
  write sent from an unknown wallet. See [`docs/alerts.md`](docs/alerts.md).
- **Continuous checks.** CI builds and tests the contracts (with deep fuzz and invariant runs) and
  the services on every push. The Security workflow runs Slither (failing on any Medium or High),
  CodeQL and a TruffleHog secret scan.
- **Audit notes.** The code has had an internal review and an automated pre-audit grade. It has
  **not** been reviewed by an independent firm yet. Reviewed static-analysis findings are listed in
  SECURITY.md with their reasons.

To report a problem, please use a private GitHub security advisory on this repository or the contact
in [SECURITY.md](SECURITY.md). Please do not open a public issue for a security problem.

## Audit

Security 8.9/10 (9.2 before the cap for one open Medium). Internal pre-launch audit (repo-audit-grade),
2026-12-21, commit 5f2d3e5. The Medium (M-4) was fixed afterwards in dd689b2; not re-audited since. Not an
independent audit.

## Roadmap

**V1: Elysium at launch**

- About 280 markets across football, NFL, NBA, tennis and cricket on Elysium (chain 99901).
- Up to 2x leverage, USDC settlement, the results oracle with two signers, match locks.
- $CLBR with staking, fee tiers, the daily fee split, buyback and burn, promotion votes and fan
  leagues.
- The web app, the API and team alerts.

**V2: the Hyperliquid flagship board**

- Up to 15 flagship markets on Hyperliquid through HIP-3. Each month the top market by volume is put
  to a promotion vote of stakers.
- The same Form Price, pushed to Hyperliquid every few seconds.
- A 14-day soak with strict checks before the board opens.
- The V2 code is already in this repository ([`src/hip3/`](src/hip3), [`docs/HIP3.md`](docs/HIP3.md))
  and switched off in V1.

## Repository layout

```
.
├── contracts/            Solidity contracts (Foundry)
│   ├── src/              ClubOracle, PerpEngine, LiquidityPool, CLBR suite, votes, leagues
│   ├── script/           deploy scripts (launch run, testnet runs) and the market list
│   ├── test/             unit, fuzz, invariant and deploy-script tests
│   └── deployments/      on-chain deployment records
├── src/                  services (TypeScript, Bun)
│   ├── ingest/           results sources, one adapter per sport
│   ├── quorum/           2-of-3 agreement between sources
│   ├── confirm/          the 10-minute confirmation window
│   ├── elo/              rating engines per sport
│   ├── price/            rating to Form Price, the ±15% clamp
│   ├── signer/           signer A and the signer B service
│   ├── oracle/           price, hold and lock posting
│   ├── match-state/      fixtures, kickoff and match locks
│   ├── keepers/          liquidator, result windows, withdrawals, fee router
│   ├── indexer/          contract events into Postgres
│   ├── api/              HTTP and tRPC API for the app
│   ├── alerts/           team alert checks and the Telegram client
│   ├── hip3/, hl/        V2: Hyperliquid flagship board (off in V1)
│   ├── db/               schema and migrations (Drizzle)
│   └── spec/params.ts    every numeric parameter in one place
├── data/history/         historical results used to seed and replay ratings
├── scripts/              operator tools: deploy checks, verification, replays, keystores
├── test/                 service tests (Bun)
├── tools/                the words check used in CI
├── docs/                 deploy, operations, token, alerts and V2 notes
├── SECURITY.md
├── CHANGELOG.md
└── LICENSE               MIT
```

## Tech stack

| Area | Tools |
| --- | --- |
| Contracts | Solidity, Foundry (forge, anvil), OpenZeppelin |
| Services | TypeScript on Bun, Hono, tRPC v11, viem |
| Data | Postgres with TimescaleDB, Drizzle ORM, Redis with BullMQ |
| Keys | Foundry encrypted keystores, unlocked at hidden prompts |
| Edge | Cloudflare in front of the app and the API |
| CI | GitHub Actions: forge build and test, tsc, Bun tests, words check, Slither, CodeQL, TruffleHog |

## Getting started

### Requirements

- [Bun](https://bun.sh) 1.4 or later
- [Foundry](https://book.getfoundry.sh) (forge, anvil)
- Docker, for a local Postgres with TimescaleDB and Redis

### Install

```bash
git clone https://github.com/Cluboradev/cluboradev.git
cd cluboradev
bun install --frozen-lockfile
cp .env.example .env    # fill in your own values; never commit this file
```

### Run the tests

```bash
bunx tsc --noEmit          # typecheck
bun tools/banned-words.ts  # words check
bun test                   # service tests
```

### Build and test the contracts

```bash
cd contracts
sh install-deps.sh         # pinned dependencies
forge build --sizes
forge test
```

### Run locally

```bash
docker compose up -d       # Postgres + TimescaleDB and Redis
bun run db:migrate         # create the tables
bun run seed -- --write    # replay the history of all five sports into the tables
bun run api                # the API
bun run worker             # the worker (asks for keystore passwords at hidden prompts)
```

The worker runs without keys too: it then ingests results and updates ratings, and leaves the
signing parts off.

## Links

- Site: [myclubora.org](https://myclubora.org)
- Testnet app: [testnet.myclubora.org](https://testnet.myclubora.org)
- Security policy: [SECURITY.md](SECURITY.md)
- Token details: [docs/TOKEN.md](docs/TOKEN.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)

---

<sub>Clubora is not affiliated with, endorsed by or sponsored by any club, league, team, player, tour
or governing body. Names are used only to identify the results a market follows. $CLBR and Clubora
markets are not an investment, and there is no promised return. Trading with leverage can lose the
whole margin. Released under the [MIT License](LICENSE).</sub>
