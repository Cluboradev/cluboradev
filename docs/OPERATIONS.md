# Operations

## Processes

| Process | Command | What it runs (B§1) |
|---|---|---|
| api | `bun run api` | Hono REST (B§10) + tRPC (`/trpc`, B§8 data) |
| worker | `bun run worker` | results-ingest-{fb,nfl,nba,ten,cri}, quorum, confirm-window, match-state, regression, oracle-pusher-ely, window keeper, indexer (Elysium), liquidator keeper |
| hc | `bun src/services/hc.ts` (M5) | oracle-pusher-hc every 3 s, halt-guard, indexer (HyperCore) |

All services default to `DRY_RUN=1`, which signs but never sends. Set `DRY_RUN=0` only when going live.

## Env (the operator fills `.env`; never paste keys in chat)

Database and queues: `DATABASE_URL`, `REDIS_URL`. Sources: `FOOTBALL_DATA_ORG_TOKEN`,
`THESPORTSDB_KEY`, `BALLDONTLIE_API_KEY`, `CRICKETDATA_API_KEY`.
On-call: `PAGER_WEBHOOK_URL`. Season starts: `NFL_SEASON_START`, `NBA_SEASON_START`.
Elysium: `ELYSIUM_RPC_URL`, `ELYSIUM_CHAIN_ID`, `ELYSIUM_ORACLE`, `ELYSIUM_ENGINE`,
`ELYSIUM_POOL`, `ELYSIUM_USDC`, `ELYSIUM_FROM_BLOCK`, plus the keys `ORACLE_SIGNER_A_KEY`,
`ORACLE_SIGNER_B_KEY`, `ELY_PUSHER_KEY`, `WINDOW_KEEPER_KEY`, `LIQUIDATOR_KEY`.

## Tier 2 go-live on Elysium mainnet (when you say so)

1. Fill `contracts/.env` (public addresses) and import the deployer key: `cast wallet import clubora-deployer --interactive`.
2. Deploy: the mainnet box in `docs/DEPLOY.md` (you run it).
3. Put the printed addresses in `.env`, set `ELYSIUM_CHAIN_ID=99901` and `ELYSIUM_FROM_BLOCK` to the deployment block.
4. `bun run db:migrate`, then seed all five sports: `bun run seed -- --write`.
5. Start `api` and `worker` with `DRY_RUN=1` and watch the `pushes` table fill with `dry-run` rows matching the Form Prices.
6. Switch to `DRY_RUN=0`. The first ely pushes post every market's price; check `priceOf` for a few clubs.
7. Seed the pool (LP deposit) before opens: with NAV 0, every open is refused by the 2% cap.

Open items before cricket goes live: N-079 (check CricketData.org once keyed) and N-061 (Afghanistan history).
