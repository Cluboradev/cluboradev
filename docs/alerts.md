# Clubora alerts

Error and risk alerts for the team (playbook 06b, the Cofer way; SPEC_NOTES N-122). The code is in
`src/alerts/` (format, the Telegram client, the alerter, the checks). The worker and the API post
through the alert bot to **one group: "Alert Test"** (`ALERT_CHAT_ID`), the owner's shared error group.
The staff group (`STAFF_CHAT_ID`) gets everything else: release posts, tech updates, the daily summary
and the launch board. **Nothing automated goes to the staff group yet.** Nothing is copied, and
nothing alternates between the two groups. Both processes refuse to post if the two ids are the same.

## How to read an alert

```
🟡 ALERT · signer-b-down
CLUBORA · TESTNET 46630

What happened: Signer B cannot be reached: the SSH tunnel to the signer server (port 8788) is not open. Prices, match locks and holds cannot be signed.
Who acts: Dev checks the tunnel loop on the Mac and the signer-b tmux on the server.
Tx: https://…/tx/0x…        (when there is one)
```

- 🔴 act now · 🟡 needs attention · 🟢 back to normal (`🟢 CLEARED · name (reason)`).
- The second line names the project and the chain: `TESTNET 46630` or `MAINNET 99901` (the owner's
  choice for Clubora, 2026-12-12; the playbook's default has no chain line).
- One post when an alert starts and one when it ends, also across restarts (the open alerts live in
  Redis). 🔴 alerts repeat every 30 minutes while open, with `Still open after Xm.`
- A post that fails is kept in the outbox and sent again 10 s later; never dropped. At most 18 posts a
  minute per process.
- RPC quiet period: while `rpc-down` is open, and for 5 minutes after, 🟡 alerts are held back (the
  outage causes them). 🔴 alerts are never held back.
- No keys, no passwords, no private data. Addresses are shortened (`0x1234…abcd`), except a wallet that
  must be topped up. Error texts pass a redact step (no token, no URL with a key).
- Trader exits are never paused by an alert: closes during a match lock queue and settle after it (L-13).

## Every alert

Thresholds by name in `src/alerts/checks.ts` (`LIMITS`); the floors in `.env`.

| Name | Icon | Trigger and threshold | Why that threshold | Who acts | Clears when |
|---|---|---|---|---|---|
| `worker-down` | 🔴 | the worker's heartbeat in Redis older than 3 minutes (the API watches it) | the worker writes it every minute; it cannot report its own death | Dev restarts the worker (keystore passwords at its prompts) | the worker is back |
| `pusher-stalled` | 🔴 | the price pusher has not finished a pass for 2 minutes (it runs every 3 s) | prices stop reaching the chain | Dev checks the worker window, restarts it if stuck | it runs again |
| `match-locks-stalled`, `liquidator-stalled`, `window-keeper-stalled` | 🔴 | that loop has not finished a pass for 4 intervals, at least 2 minutes | locks, liquidations, queued closes, windows or payouts stop | Dev checks the worker window | it runs again |
| `<loop>-failing` | 🟡 | a worker loop threw 5 passes in a row | single failures retry by themselves | Dev checks the worker log | it passes again |
| `signer-b-down` | 🔴 | signer B's service did not answer 3 checks in a row (one a minute); says when the SSH tunnel is the cause | short blips are normal; after 3 minutes prices and locks wait | Dev checks the tunnel loop and the signer-b tmux | signer B answers again |
| `signer-disagree-<club>` | 🔴 | signer B refused to co-sign a price signer A signed, the first time (N-132) | the two-key rule is working: a disagreement is never overridden | Dev checks both signers' prices and signer B's log | that club posts |
| `oracle-post-unusual-<tx>` | 🔴 | an oracle post, hold or lock (both signatures) was sent by a wallet other than Clubora's pusher; checked every minute; open for 24 hours (N-132) | only the pusher sends oracle writes, so another sender means a signer key or a signed message is in use outside Clubora | Dev and the owner now: stop the signer sessions, check both signer machines, compare the post with the worker's prices | 24 hours after it was seen |
| `timelock-scheduled-<id>` | 🔴 | a change was scheduled on the timelock that owns the contracts (target and call shown); checked every minute (review L-27) | only the owner wallet can schedule, and the change can run once the delay (48 hours on mainnet) has passed; an unexpected one means the owner wallet is in use outside Clubora | The owner confirms it was theirs; if not, the owner cancels it on the timelock and dev checks the wallet | when its delay has passed |
| `hip3-push-failing-<dex>` | 🔴 | the flagship oracle push (setOracle) of a Hyperliquid dex failed 10 passes in a row (about 30 s) | Hyperliquid falls back to the book mark after 10 s without updates | Dev checks the worker log and the oracle updater wallet | that dex pushes |
| `hip3-builder-low` | 🔴 | the builder address holds under 100 USDC perps account value (checked every 10 min) | Hyperliquid: "The builder must have at least 100 USDC in perps account value" | Owner tops up the builder address | back at 100 or more |
| `fee-routing-failing` | 🔴 | the daily FeeRouter.distribute() call failed 3 times in a row | without it the 80/10/5/5 fee split never happens (Overview "Token: Fee routing") | Dev checks the worker log and the window keeper's gas (`gas-low-window-keeper` covers low gas) | the next call is sent |
| `indexer-rebuilt` | 🟡 | the indexer found its records built from another deployment (or unstamped) and rebuilt them from chain | N-126: one index, one deployment (B§1) | Dev checks the deployment record and the env | posted once per deployment |
| `price-post-failing-<club>` | 🟡 | a club's Form Price failed to post 3 passes in a row; names the post interval limit or the 15% move limit when one is the cause | one failure retries next pass | Dev checks the pusher log and the wallet's gas | that club posts |
| `price-move-capped-<club>` | 🟡 | a post was capped at the ±15% move limit | a jump that big is rare; the rest follows one interval apart | Nothing if a big result explains it; else dev checks the result | the price caught up |
| `lock-near-cap-<club>` | 🟡 | a club has been locked for its match within 24 h of the 6-day cap | the lock ends on its own at the cap, result applied or not | Dev checks why the result is not applied (sources, holds) | the lock is released |
| `results-missing` | 🟡 | games of the last 14 days are past their playing time (a day; test cricket six) with no result applied; one alert for all, with the count and the newest five | their clubs stay locked until the 6-day cap and their Form Price waits | Dev checks the result sources for those games (one source only, renamed teams, postponed) | every recent result has arrived |
| `close-not-settled-<pos>` | 🟡 | a queued close failed to settle 3 passes in a row after the lock ended | the trader waits for the payout | Dev checks the keeper log and gas | settled |
| `withdrawal-not-paid-<id>` | 🟡 | a queued pool withdrawal failed to pay 3 passes in a row after its window closed | the LP waits for the payout | Dev checks the keeper log and gas | paid |
| `liquidation-failing-<pos>` | 🔴 | liquidating a position failed 3 passes in a row | the pool carries the loss while it stays open | Dev checks the liquidator at once | liquidated |
| `gas-low-<wallet>` | 🟡 | the pusher, window keeper or liquidator wallet under `ALERT_MIN_GAS` (default 0.001; about 800 keeper transactions on 46630); the full address is shown | room to top up before it stops | Top up that wallet | topped up |
| `pool-low` | 🟡 | the pool's value under `ALERT_MIN_POOL_USDC` (default 5,000) | open-interest caps shrink with it | Dev checks payouts; the owner decides on liquidity | back above the floor |
| `club-held-<club>` | 🟡 | a club is on HOLD on chain (its trading paused); the contracts have no global pause, so this is the pause alert | a hold means result sources disagree | Dev checks the result sources | the hold lifts |
| `rpc-down` | 🟡 | the chain RPC failed for 5 minutes | short blips are normal | Dev checks the RPC provider | it answers again (then 5 minutes quiet) |
| `api-down` | 🔴 | the API did not answer `/health` 3 checks in a row (the worker watches it) | the web app cannot load or build orders | Dev checks the API window | it answers again |
| `api-errors` | 🟡 | 5 or more server errors (5xx) in 5 minutes; clears under 2 | single errors stay in the log | Dev checks the API log | under 2 |
| `job-failing-<job>` | 🟡 | a worker job (ingest, calendar, confirm, kickoff, live, regression) failed 3 times in a row | single failures retry by themselves | Dev checks the worker log | it passes again |
| `ci-failed-<workflow>` | 🟡 | the ci or security workflow failed on main (GitHub Actions `ci-alert.yml`; needs the two GitHub secrets) | a red main must be fixed before the next deploy | Dev checks the run | (one post per failed run) |

Not posted (log only): single failures, deferred posts waiting for the post interval, dry runs.

## Settings (`~/clubora/.env`, never committed)

| Setting | What |
|---|---|
| `ALERT_BOT_TOKEN` | the alert bot's token, typed at a hidden prompt by `bun scripts/alert-setup.ts token` |
| `ALERT_CHAT_ID` | the alert group "Alert Test" |
| `STAFF_CHAT_ID` | the staff group (nothing automated posts there; kept to refuse a mix-up) |
| `ALERT_MIN_GAS`, `ALERT_MIN_POOL_USDC` | floors (defaults 0.001 and 5,000) |
| `ALERT_EXPLORER_URL` | explorer for tx links on chains without one in the config (mainnet) |

`scripts/alert-setup.ts`: `token` (hidden prompt), `chats` (getUpdates: the groups the bot can see;
`--save "<alert title>" "<staff title>"` writes the two ids), `check` (getChat on both, posts nothing),
`test` (one test post to the alert group only).

## Mainnet

Mainnet uses the **same "Alert Test" group** (playbook 06b, owner 2026-12-17, N-130): no new group,
no new bot. Posts from mainnet carry `MAINNET 99901` on their chain line. Set `ALERT_EXPLORER_URL` to the
Elysium explorer for transaction links.

## Pinned guide (for the alert group)

```
CLUBORA Alerts: what each post means

Icons: 🔴 act now · 🟡 needs attention · 🟢 back to normal
Every post names the chain (TESTNET 46630 or MAINNET 99901).
One post when something starts, one when it ends. 🔴 repeats every 30 min while open.
Trader exits are never paused by any of these: closes during a match lock settle after it.
This group gets errors and risk alarms only. They never go to the staff group.

SERVICES
🔴 worker-down: the worker stopped. Who: dev restarts it.
🔴 pusher-stalled / <loop>-stalled: a worker loop is stuck. Who: dev.
🔴 api-down: the API does not answer. Who: dev.
🟡 api-errors, job-failing, <loop>-failing: repeated errors. Who: dev checks the log.
🟡 rpc-down: the chain RPC failed for 5 min. Who: dev checks the provider.

ORACLE
🔴 signer-b-down: signer B or its tunnel is down; prices and locks wait. Who: dev.
🔴 signer-disagree-<club>: signer B refused signer A's price. Who: dev; never override.
🔴 hip3-push-failing-<dex>: flagship prices are not reaching Hyperliquid. Who: dev.
🔴 hip3-builder-low: the builder address is under 100 USDC. Who: owner tops up.
🟡 price-post-failing-<club>: a price failed to post 3 times. Who: dev.
🟡 price-move-capped-<club>: a move over 15% was capped. Who: nobody if a big result explains it.
🟡 lock-near-cap-<club>: a match lock is near its 6-day cap. Who: dev checks the result.
🟡 results-missing: games past their playing time with no result. Who: dev checks the sources.
🟡 club-held-<club>: trading on a club is on HOLD. Who: dev checks the sources.

MONEY
🔴 liquidation-failing-<pos>: a liquidation keeps failing. Who: dev at once.
🟡 close-not-settled-<pos> / withdrawal-not-paid-<id>: a queued payout is stuck. Who: dev.
🟡 gas-low-<wallet>: a keeper wallet is low (full address shown). Who: top it up.
🟡 pool-low: the pool is under its floor. Who: owner decides.
🟡 ci-failed-<workflow>: CI failed on main. Who: dev.
```
