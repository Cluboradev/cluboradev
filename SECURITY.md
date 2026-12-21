# Security

**Internal review only, not independently audited.** The contracts and services have had an
internal review (findings and fixes in docs/SPEC_NOTES.md N-091 to N-101), not an audit by an
independent firm. Treat them as such until one is published.

## Reporting a problem

Please report security problems privately to **clubora55@gmail.com**, or through a private GitHub
security advisory on this repository. Do not open a public issue for a security problem. We reply
to every report.

## Scope

- Contracts in `contracts/src`: ClubOracle, PerpEngine (upgradeable through a timelock),
  LiquidityPool, CLBRToken, CLBRStaking, FeeRouter, BuybackBurn, PromotionVotes, FanLeagues.
- The services in `src/`: results ingestion and quorum, rating and price pushes, match locks,
  keepers, the signer B service, API.

## Roles and limits

- **Oracle signers.** Every price post, HOLD and match lock needs two signatures. Signer A is a
  keystore in the worker. Signer B is its own service with its own keystore and password, reached
  with an authenticated request; it checks each request against the chain before signing.
  - **Week 1 of V1: both signers run on cofer-server** (owner decision N-132), as two separate
    Linux users that cannot read each other's keystore. Only the worker's user may connect to
    signer B's port. One machine is a weaker split than two: whoever takes that machine over
    as root holds both keys.
  - **From week 2, signer B runs on its own machine** (`move-signer-b.sh`, same address, no
    on-chain change). The worker's user then reaches it only through a tunnel-only SSH account
    that allows no login.
  - On the test chain 46630, signer B runs on cofer-server as its own user as well.
- **On-chain limits** apply whoever signs. ClubOracle refuses a post more than 15% from the club's
  last price, or within its post interval of the last post for that club. So on mainnet even both
  keys together move a club at most 15% per 10 minutes.
- **Match lock.** From scheduled kick-off until the result is applied and the price has converged,
  PerpEngine opens no new positions on the club. Closes asked for in that time are queued and
  settle at the post-result price. Liquidations keep working. A lock lasts at most 6 days. Locks
  fail closed: each is set to the 6-day cap and released by the worker once the price has
  converged, never by time, so an outage of the worker or signer B keeps the club locked rather
  than reopening it at the old price (N-111).
- **Timelock.** The PerpEngine owner is a TimelockController; only the timelock proposer can
  schedule a change. The delay is **48 hours on mainnet**, enforced by the deploy script. On the
  test chain (46630) it is **0 seconds**, so changes can be tried quickly.
- **Owner wallet.** On mainnet the timelock's proposer, executor and canceller is **one owner
  wallet (the project owner)**, an ordinary wallet, not a multisig (N-130). Every change it schedules
  is public on chain at once (`CallScheduled`) and waits the 48 hours; the `timelock-scheduled` alert
  tells the team the minute it is scheduled, so there are two days to react before it can run. On the test chains the proposer is a
  keystore.
- **Post interval.** ClubOracle's minimum time between posts for one club is set at deployment:
  **exactly 10 minutes on mainnet**, enforced by the deploy script, and **30 seconds on the test
  chains** (46630, 99801), so test runs finish in minutes.
- **Lock gap.** ClubOracle's least time between the end of one match lock and the start of the
  next for a club is also set at deployment: **exactly 1 hour on mainnet**, enforced by the deploy
  script and checked by check-deploy, and **60 seconds on the test chains**, so a test run never
  waits for it (N-109). The gap keeps the two signers from holding a market locked forever.
- **Parameter bounds.** `setParams` refuses a maintenance margin outside 2%-25%, or a perp rate
  between longs and shorts above 1% per day.
- **Window keeper.** It opens the liquidity pool's result window (at most 15 minutes each). A
  window stays open while the lock that began before its end holds (N-111). A queued LP withdrawal
  settles only while no window is open on a club where the pool holds exposure, so it settles at the
  fully priced NAV (N-113, N-136); the club's next match does not reopen a closed window.
  The pool tracks at most **128 windows** at once (open, or closed and not yet pruned). Each
  `openWindow` prunes up to 8 closed ones, anyone can call `prune(n)`, and a 129th window is
  refused until some close (`TooManyWindows`; the keeper then sends `prune`). So a withdrawal never
  scans more than 128 windows, however long the pool sits idle: about 0.19M gas after 3,000 idle
  windows. With 128 windows held open on 128 different clubs, `prune(128)` costs about 1.90M gas
  (N-114, `test/WindowBounds.t.sol`). Measured with all 330 markets active, 330 locked clubs and 128
  windows: `deposit` about 12.6M gas, `requestWithdraw` about 3.2M and `processWithdraw` about 12.7M,
  all under 40% of the 32M per-transaction cap; the cost grows with active markets, not with time. If signer B is down for days, locks are not released and
  windows stay open: at about 28 a day the list fills in about 4.6 days, after which new windows
  are refused (and a withdrawal request does not wait for them) until locks are released; part of
  the outage cost below.
- **Deposits at the marked value (N-133).** A deposit is priced at the pool's cash plus what
  traders currently owe it (their unrealised losses, up to the margin the engine holds), not at the
  lower settled value, so a deposit cannot buy shares cheaply just before losing positions are closed.
  Deposits are also refused while a result window is open, and while a club the pool holds exposure
  on is under its match lock (the result may already be public but not yet priced). Withdrawals
  keep their own rules. Each test that bought shares before a known price move now ends with no gain
  (`test/DepositPricing.t.sol`, two invariants in `test/Invariants.t.sol`).
- **Withdrawals during a match lock (N-135, N-136).** A withdrawal requested while a club the pool holds
  exposure on is under its match lock is queued, like one made in a result window. A queued withdrawal is
  paid only when a withdrawal made at that moment would be paid at once: no result window open and no
  match lock held on a club where the pool has exposure, checked when it is paid, at the NAV then. The
  score is public during the match, so leaving at minute 85 at the pre-result NAV would push the loss onto
  the LPs who stay; a request kept from an earlier match cannot be cashed during a later one either.
  Locked exposure under **0.1% of the pool's cash** holds neither deposits nor withdrawals, so a dust
  position cannot block the pool (`test/LockedExposure.t.sol`, two invariants).
- **How long a queued withdrawal waits (N-136).** As long as any club the pool has exposure on (above
  the floor) is locked or in its result window. Each lock lasts at most 6 days and a club needs a 1-hour
  gap before its next lock, but matches on different clubs can overlap, so on a busy weekend a queued
  withdrawal can wait until the last exposed match is priced. Deposits wait under the same rule (N-133).
  Anyone can pay a ready request (`processWithdraw`), and the worker does it on its next pass.
- **No bad debt in the deposit price (N-135).** A position past zero equity can repay only its margin,
  so the marked value counts what traders owe as collectable only because no position can be past zero:
  the maintenance margin is **15%**, the oracle's largest move per post, so one post cannot take a
  position that was not liquidatable below zero equity, and keepers liquidate between posts. The pool
  refuses deposits while maintenance is set under 15% (`MaintenanceBelowMove`), and refuses a first
  deposit into a pool whose cash is all owed to traders (`test/DepositBadDebt.t.sol`; with keepers
  acting between posts, two invariants: no position past zero equity, and a depositor gets back what it
  paid once every loss is realised).
- **Pool position lock (N-134).** The launch mints the USDC/$CLBR Uniswap v4 position straight
  into `PositionLock`, which has no owner and no way to move the position or take liquidity out; its
  only call sends the position's trading fees to the treasury.
- **Deposit floor (N-115).** LiquidityPool refuses deposits once a share is worth less than 1e-12
  USDC units (a millionth of the first deposit's price): the pool's cash is then almost all owed to
  traders, so a deposit would only back their claims and take over the pool's shares, and share
  counts would grow until a withdrawal overflowed. Share maths is full precision (`Math.mulDiv`).
  Found by the deep invariant run on CI (`test/SharePrice.t.sol` replays it).
- **Signer B lock rules (N-114).** Signer B signs a new or moved lock only for the full 6 days
  (end = start + 6 days, start at most 2 minutes in the past). It keeps the start of a lock in
  effect and never signs an earlier end. It still signs a release, since releasing after the
  result and the converged price is the worker's job (oracle trust, below). The rule holds when it
  signs: lock signatures carry no expiry, so a compromised worker could hold a signed lock (with a
  higher nonce) and send it later, when ClubOracle moves its start up to the block time. That adds
  nothing to what a release signature already allows; it stays under oracle trust (I-5).
- **$CLBR owners.** CLBRStaking (fee tiers, at most 8) and PromotionVotes (opening a vote) are
  owned by the TimelockController, like PerpEngine: every change waits the timelock delay (48 hours
  on mainnet). The deploy record lists every role holder; check-deploy compares them with the chain.
- **Order building** (POST /v1/orders, orders.build) is limited to 20 requests a minute per client:
  an IPv4 address, or an IPv6 /64 (one home or server usually holds a whole /64; N-114).
- **API errors** carry no stack trace and no internal message: an internal error answers
  `internal error` (the server log keeps the detail), whatever NODE_ENV is set to (N-114).
- **Buy-and-burn keeper.** It can only trigger a swap of USDC for $CLBR through the router fixed at
  deployment, to the contract itself: at most 10% of the balance, once an hour, with a minimum
  output. Everything bought is burned. The keeper (queued update 08) takes the minimum output not
  from the pool price of the moment: never above the owner's maximum price, never more than 3% above
  its own 30-minute record of the pool price, and never below the simulated buy less 1%. The swap's
  deadline is the block's own time; the minimum output is what bounds the price.
- **Liquidation and settling** queued closes are open to anyone; the keeper service is one caller.

## $CLBR

$CLBR gives access: fee cuts, promotion votes and fan leagues. A share of trading fees is returned
to stakers as a USDC rebate (5% of net fees). Not an investment, no promised return. Stake is locked
for 7 days after each stake. Vesting is by OpenZeppelin `VestingWallet`, with no admin (N-131).

## Keys

Every signing key is an encrypted keystore, unlocked at a hidden prompt when a service starts. No
key, password, secret file or `.env` file is ever committed; the publish step refuses any secret
pattern.

## Known and accepted

- **L-4.** The LP result window starts when full time is detected (one ingest poll after full
  time), not at full time itself. Kept: the owner kept the spec's result-window rule, and exposure
  caps bound what one match can move the pool.
- **L-10.** The window keeper can open windows back to back, each at most 15 minutes. Kept: a
  cooldown would let an LP leave between two closely spaced results, which is what the window
  prevents. The keeper key is a separate wallet.
- **Outage cost (N-111).** If the worker is down after kick-off, the club stays locked until it is
  back (at most 6 days): no new positions on it and its LP withdrawals queue (N-135). Closes queue and
  liquidations keep working. This is the price of failing closed.
- **Oracle trust.** The oracle is trusted, not trustless. The limits above bound the damage from
  stolen keys but do not remove it.

## Audit

Security 8.9/10 (9.2 before the cap for one open Medium). Internal pre-launch audit (repo-audit-grade),
2026-12-21, commit 5f2d3e5. The Medium (M-4) was fixed afterwards in dd689b2; not re-audited since. Not an
independent audit.

## Static analysis (Slither triage, N-113)

CI runs Slither on every push and fails on any Medium or High finding. Every detector is on. Each
finding reviewed and judged not a defect is marked at its exact statement with
`// slither-disable-next-line <detector> -- <reason>`, so a new finding of the same type anywhere
else still fails the build (checked with a probe contract). The marked statements (29):

| Contract, function | Detector | Why it is not a defect |
|---|---|---|
| PerpEngine `openingFee` (2), `open` (2), `_liquidatable` (2), `_pendingFunding` (3) | divide-before-multiply | rounding of at most a few base units (micro-USDC, or a 1e18-scaled rate); covered by the fuzz tests (unchanged price round trip, long/short symmetry, fee bound) |
| FeeRouter `distribute` (`total == 0`), LiquidityPool `deposit` (`shares == 0`, and `n == 0` for a pool whose cash is all owed, N-135) | incorrect-equality | intended zero checks, not a balance an attacker can steer to equality |
| BuybackBurn `buyAndBurn` (the swap) | reentrancy-balance | the amount bought is the balance difference around the Permit2 approvals and the Universal Router swap (N-131); the router and Permit2 are fixed at deployment, the function is keeper-only and `nonReentrant` |
| PerpEngine `open`, `_close`, `liquidate`, `fundingIndex`, `equityOf`, `isLiquidatable`, `netExposure`, `traderClaim`, `_sportNet` (`priceOf`) | unused-return | the price's update time is not needed: prices change only on results, and the match lock covers the time a price is stale |
| ClubOracle `_check` (2), FanLeagues `join` (`tryRecover`) | unused-return | the third value (the error argument) is not needed; the error code is checked |
| CLBRStaking `_checkpoint` (`history.push`) | unused-return | the returned previous and new values are not needed |
| LiquidityPool `windowClosed` (`lockOf`) | unused-return | only the lock's start is needed |

test/slither-triage.test.ts keeps this list and the marks in the contracts in step.

## Build

`GET /health` on the API gives the commit it runs. The contracts build with solc 0.8.28 and
explicit remappings, so the bytecode does not depend on the checkout path. `scripts/check-deploy.ts`
compares live code with the build.

## Not covered

Third-party results sources, Hyperliquid and the Elysium chain itself are outside this project.
Clubora is not affiliated with any club, league, team, player, tour or governing body.
