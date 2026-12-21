# Changelog

All notable changes to this project are documented here (Keep a Changelog format).

## Unreleased

### Review fixes of 2026-12-21, third review (SPEC_NOTES N-136)
- **Queued withdrawals (M-4).** A queued pool withdrawal is paid only when one requested at that moment would
  be paid at once (no result window and no match lock on a club the pool has exposure on), so a request kept
  from an earlier match cannot be cashed at minute 85 of a later one. A queued withdrawal can therefore wait
  while overlapping matches are played.
- **Withdrawal keeper (L-33).** Each queued withdrawal is sent on its own, and the keeper reads past those not
  yet ready, so one that cannot be paid no longer stops the others.
- **Checks.** check-deploy reads the maintenance margin and the pool's exposure floor (I-41); the testnet
  end-to-end run fails a liquidation that left bad debt (I-36); launch-day Box 6b has a STOP case for a pool
  set up during the launch run (L-15). Testnet redeploy in docs/TESTNET.md §8.

### Review fixes of 2026-12-21, second review (SPEC_NOTES N-135)
- **Pool withdrawals during a match (M-3).** A withdrawal requested while a club the pool holds exposure on
  is under its match lock is queued and settles once every lock started by then has ended, at that NAV, so
  an LP who sees the score at minute 85 can no longer leave before the result is priced.
- **Dust cannot block the pool (L-28).** Locked exposure under 0.1% of the pool's cash holds neither
  deposits nor withdrawals.
- **Bad debt never priced into deposits (L-29).** The maintenance margin is 15% (was 10%), the oracle's
  largest move per post, so one post cannot take a position that was not liquidatable past zero equity; the
  pool refuses deposits if it is ever set lower, and refuses a first deposit into a pool whose cash is all
  owed to traders. Testnet redeploy in docs/TESTNET.md §7.
- **Server.** Root never reads, writes, moves or removes a file in the clubora or signer B users' folders
  itself, including the release install and `ship.sh` (L-21, L-30); signer B's oracle and RPC are checked
  and quoted before they reach its command (L-31).
- **Smaller fixes.** A Tier 2 amount or position id above 2^256 - 1 gets a clear 400 (L-22); the record,
  Sourcify and env scripts read a launch resumed with `finishLaunch` (L-32); `clubora-release test N`
  writes a local preview and posts nowhere (L-26).

### Review fixes of 2026-12-21 (SPEC_NOTES N-133, N-134)
- **Liquidity pool deposits (N-133).** A deposit is priced at the pool's cash plus what traders owe it
  (their unrealised losses, up to the margin held), so it cannot buy shares cheaply just before losing
  positions are closed. Deposits are refused while a result window is open, and while a club the pool
  holds exposure on is under its match lock. Two new invariants; testnet redeploy in docs/TESTNET.md §6.
- **Pool position lock (N-134).** The launch mints the USDC/$CLBR v4 position into `PositionLock`, which can
  never move it; its trading fees go to the treasury. The launch skips a pool set up first at a price no
  dearer than planned, refuses before sending anything when it is dearer, runs with `--slow`, and can be
  finished after a failed transaction (`finishLaunch`, `scripts/launch-resume.ts`). The mainnet USDC and
  Uniswap addresses are pinned. The fork rehearsal runs in CI.
- **Alerts.** `timelock-scheduled-<id>`: every change scheduled on the timelock. The oracle-senders alert
  keeps its place across restarts.
- **Server.** Clubora's Redis has a password. Testnet signer B runs as its own user, not root. Root never
  runs, writes or installs a file from the clubora user's folders; every root box is sent to `/root` from
  the Mac. The week-2 signer B move gives the worker's user a tunnel-only account, no login.
- **Smaller fixes.** Match locks look back past the results catch-up (8 days); a Tier 2 amount with a
  decimal point gets a clear 400; the staff kit goes out once (Box 13 step 7).
- **Docs.** "One owner wallet (the project owner)" behind the 48-hour timelock, not a multisig; both
  signers on cofer-server in week 1, signer B on its own machine from week 2; worst-case window gas.

### V1 readiness (2026-12-12 to 2026-12-17, SPEC_NOTES N-116 to N-132)
- **Web app (N-116 to N-118, N-120).** The handoff design on the live backend, a test wallet on the test
  chain, flagships from the backend list.
- **Geo-block at the API (N-119).** Orders from blocked countries answer 451.
- **Pool withdrawals paid by the worker (N-121); the fee split sent (N-124).**
- **Alerts to Telegram (N-122).** Errors and risks to Alert Test, the playbook's format.
- **Tier 1 on Hyperliquid testnet (N-123); three sources per competition (N-128).**
- **BuybackBurn on 46630 redeployed (N-125).** Its keeper and router were fixed to the wrong wallet.
- **One index per deployment (N-126); results applied in order (N-127).**
- **Two versions (N-129).** V1 on Elysium; V2 the HIP-3 flagship board.
- **One-run launch (N-130).** `DeployLaunch.s.sol` deploys and hands over to the 48-hour timelock in one
  run; changes after launch wait 48 hours.
- **Token and liquidity (N-131).** 1,000,000,000 CLBR, vesting with no admin, a single-sided Uniswap v4 pool,
  buyback through the Universal Router.
- **Signers week 1 (N-132).** Both oracle signers on cofer-server as separate users; signer B moves to its
  own machine in week 2.

### MIT license headers in the Solidity source (2026-12-20)
- All 22 Solidity files (contracts, deploy scripts, tests) now carry `SPDX-License-Identifier: MIT`,
  matching the repository's MIT license. They carried `UNLICENSED` before.
- Source only: the testnet deployment on 46630 is not redeployed. It was built and verified on
  Sourcify (exact match) from tag `v0.4.0-testnet`, which has the `UNLICENSED` headers, and its
  Sourcify links keep pointing at that build. Mainnet is built from the MIT source.
- A header is a comment, so only the metadata hash at the end of the bytecode changes. check-deploy
  now tells a metadata-only difference apart from a code change, and accepts it only when the
  deployment record names the tag it was built from (`sourceTag`, set to `v0.4.0-testnet` for 46630).
  Checked on 46630: every contract's executable code is identical to the MIT build.

### Deposit floor (2026-12-11, SPEC_NOTES N-115)
- The liquidity pool refuses deposits when its cash is almost all owed to traders (a share worth
  less than a millionth of its first price), so a deposit cannot be absorbed by trader claims and
  share counts cannot grow until a withdrawal fails.

### Bounded window list, full-length locks, order limit by /64 (2026-12-11, SPEC_NOTES N-114)
- The liquidity pool tracks at most 128 result windows; closed ones are pruned as windows open, and
  anyone can prune. A withdrawal's cost stays bounded however long the pool sits idle.
- Signer B signs new match locks only for the full 6 days and never shortens a lock in effect.
- Locks for matches already under way are sent first and start when signed, so a long first pass
  cannot leave them refused.
- The order limit counts an IPv6 client by its /64.
- API errors no longer show stack traces or internal messages; a body that is not JSON gets 400.
- docs/TESTNET.md lists the deployed contracts with explorer links, written from the record.

### Withdrawals wait for every open window; Slither triaged (2026-12-11, SPEC_NOTES N-113)
- A queued LP withdrawal settles only when every window open at the time of the request has closed.
- A closed result window is not reopened by the club's next match.
- Slither runs with every detector on; reviewed findings are marked where they are, with a reason,
  and listed in SECURITY.md.
- Order building counts each call in a tRPC batch against the limit.

### Tennis locked from the first live report (2026-12-11, SPEC_NOTES N-112)
- A match the schedule shows under way before its listed time (tennis order of play) starts at
  once and its players are locked; tennis's schedule is read every minute.
- Result windows are opened for market clubs only.

### Audit fixes: locks fail closed, LP window through the lock, timelock-owned staking (2026-12-11, SPEC_NOTES N-111)
- Match locks are set to the 6-day cap and released by the worker after the result, so an outage
  over full time cannot reopen a club at the pre-result price.
- A queued LP withdrawal settles only after the club's lock is released, at the fully priced NAV.
- CLBRStaking and PromotionVotes are owned by the timelock; at most 8 staking tiers.
- POST /v1/orders and orders.build: 20 requests a minute per client, then 429.
- The deploy record holds the compiler settings and every role holder; check-deploy checks them.
- Exact package versions; stateless fuzz tests (10,000 runs each in CI).

### Gas limits on Tier 2 orders; every market priced (2026-12-11, SPEC_NOTES N-110)
- POST /v1/orders gives a gas limit on every Tier 2 transaction (estimate × 1.5, as the worker),
  estimated in order (the open as if its approve had landed). A transaction that would revert is
  refused with its error by name.
- Tier 2 close is built by the same endpoint (`action: "close"`, `posId`).
- A club with no rating history yet (cri:afghanistan) is priced at the starting rating (100); the
  worker had posted 279 of 280 prices.
- 46630 redeployed with the 60-second lock gap (record in `contracts/deployments/46630.json`):
  check-deploy PASS, signer B check PASS, e2e PASS (17 steps), worker live.

### Lock gap setting and fresh e2e markets (2026-12-11, SPEC_NOTES N-109)
- ClubOracle's gap between two match locks of a club is a deploy setting: exactly 1 hour on
  mainnet (the deploy script refuses anything else), 60 seconds by default on test chains.
- Test chains list 50 e2e markets; the e2e takes a fresh one each run. `scripts/list-test-markets.ts`
  lists more through the 0-second timelock.
- Reverts are reported by name (`BadLock()`, `TooSoon()`, ...) in the e2e and the worker.

### Worker fixes from the 46630 live run (2026-12-11, SPEC_NOTES N-106, N-107)
- One transaction sender per wallet: posts, match locks and holds from the pusher wallet, window
  opens and keeper transactions are queued in order, with the nonce re-read after any error and
  retries that never skip or repeat a nonce. Every openWindow is queued in Redis until it lands.
- A worker that starts mid-match or after full time locks the club at once, and no lock is
  released while a started match has no applied result or the price has not converged.
- A club's first post gets its own gas estimate (it ran out of gas before).
- `bun scripts/fork-46630.ts`: the worker's sending and locks on a local copy of the 46630
  deployment.
- The e2e sends through the same per-wallet sender (gas estimate × 1.5): its "close short" ran out
  of gas when, one second later, the close took the dearer branch that pays out from the pool (N-108). It settles
  from its own wallet instead of the worker's liquidator wallet.

### Owner-approved changes (2026-12-10, SPEC_NOTES N-091 to N-104)
- Match locks on Tier 2: from scheduled kick-off until the result is applied and the price has
  converged, no new positions on the club; closes in that window are queued and settle at the
  post-result price. Liquidations keep working; LP withdrawals keep the result-window rule.
- ClubOracle refuses a post more than 15% from the last price, or within 10 minutes of the last
  post for the club.
- Oracle signer B runs as its own service on a separate machine (its own keystore, authenticated
  requests over an SSH tunnel, its own checks against the chain).
- Fixes from the internal review: parameter bounds on PerpEngine, a 7-day stake lock, signed
  fan-league invites, bounded buy-and-burn, reproducible contract build, a steady deploy-script
  test, and `GET /health` with the build commit. L-4 and L-10 are kept, with reasons in SECURITY.md.
- Wording: "internal review only, not independently audited"; testnet timelock 0 seconds next to
  mainnet 48 hours; signer and $CLBR rebate wording matching the code; honest limits in the
  methodology. Token allocation draft in docs/TOKEN.md.
- The live pusher starts from ClubOracle's prices, so a fresh deployment gets every price.
- ClubOracle's post interval is a deploy setting: exactly 10 minutes on mainnet (enforced), 30
  seconds by default on test chains; the pusher, signer B and the e2e read it from the chain.
- The 46630 redeploy with these changes is pending (docs/TESTNET.md §5).

### Testnet (2026-12-10)
- Elysium side deployed on the test-only testnet chain 46630 from commit 2f82bcb (Tier 2 and the
  $CLBR suite, test USDC, 0-second timelock as a test-only setting). Record:
  `contracts/deployments/46630.json`. Read-only live check: `scripts/check-deploy.ts`, all PASS.
- Live on that testnet: fixtures calendar, three sources per sport, 2-of-3 quorum, confirm window,
  ratings, Form Prices posted to ClubOracle for 279 of 280 markets (one market has no rating yet).
- Contract run with the test USDC passed every step (deposit, 2x long and short, close, keeper
  liquidation, withdraw).
- Mainnet: not deployed. Hyperliquid HIP-3 (Tier 1): not yet on testnet.

### Fixed
- The oracle pusher's passes overlapped and read each club from the chain one at a time; live
  posts are now signed locally and sent in ordered batches, recorded per batch.
- A dry run's prices were counted as published when going live.
- A test removed `contracts/broadcast` (Forge's deploy records).

### Added
- Fixtures calendar for all five sports; `scripts/check-deploy.ts`, `scripts/flow-check.ts`,
  `scripts/e2e-testnet.ts`.
- Results-only rating oracle: three public sources per sport, 2-of-3 quorum, confirm window, Elo per sport and the Form Price map.
- Tier 1 (Hyperliquid HIP-3) and Tier 2 (Elysium) market services, contracts and deploy scripts.
- $CLBR suite: token, staking fee tiers, fee router, buyback and burn, promotion votes, fan leagues.

## Tech updates

(The hourly updates after launch are listed here as they are released.)
