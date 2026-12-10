# Clubora backend

Results-only rating oracle and perpetual-market backend. Operator guides: `docs/DEPLOY.md`,
`docs/OPERATIONS.md`, `docs/SOAK.md`. MIT licensed (`LICENSE`).

Stack: Bun · Hono · tRPC v11 · Drizzle · Postgres + Timescale · Redis + BullMQ · viem · Foundry.

```
bun install
cp .env.example .env        # fill in yourself
bun test                    # all tests (Postgres at TEST_DATABASE_URL for the schema test)
bun run db:migrate          # B§9 tables (+ Timescale hypertables where available)
bun run seed -- --write     # seeding replay of all five sports into the tables
```

Clubora is not affiliated with any club, league, team, player, tour or governing body.
