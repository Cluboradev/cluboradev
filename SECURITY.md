# Security

## Reporting a problem

Please report security problems privately to **clubora55@gmail.com**, or through a private GitHub
security advisory on this repository. Do not open a public issue for a security problem. We reply
to every report.

## Scope

- Contracts in `contracts/src`: ClubOracle, PerpEngine (upgradeable through a 48-hour timelock),
  LiquidityPool, CLBRToken, CLBRStaking, FeeRouter, BuybackBurn, PromotionVotes, FanLeagues.
- The services in `src/`: results ingestion and quorum, rating and price pushes, keepers, API.

## Roles

- Two oracle signers sign every price post and HOLD; one key alone cannot set a price.
- The PerpEngine owner is a 48-hour TimelockController; only the timelock proposer can schedule
  a change.
- The window keeper opens the liquidity pool's result window (at most 15 minutes).
- Liquidation is open to anyone; the keeper service is one such caller.

## Keys

Every signing key is an encrypted keystore, unlocked at a hidden prompt when a service starts. No
key, password or `.env` file is ever committed; the publish step refuses any secret pattern.

## Not covered

Third-party results sources, Hyperliquid and the Elysium chain itself are outside this project.
Clubora is not affiliated with any club, league, team, player, tour or governing body.
