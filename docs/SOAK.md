# 14-day soak (M5)

Runs on HyperCore testnet (Tier 1) and Elysium testnet (Tier 2) with live results and real
pushes, before marketing (O "Kill criteria", day 14).

## What is measured (`src/soak/monitor.ts`, from the B§9 tables)

| Measure | Pass rule | Source |
|---|---|---|
| Wrong Form Price updates | 0: no applied result later corrected other than by an official award/forfeit, and no published price off the ±15% clamp path toward the computed Form Price | `results.note`, `pushes`, `ratings` |
| Result latency | every result applied ≤ 15 min after full time (first final report) | `result_obs.seen_at` → `results.applied_at` |
| HyperCore cadence | no gap > 6 s between pushes per Tier-1 club (target 3 s) | `pushes` (venue `hc`) |
| Source health | reports and dissent count per source | `result_obs` vs `results` |
| HOLDs | fixtures where all three sources disagreed | `result_obs` |

The first two are the day-14 kill criteria. The others tell you why one failed.

## How it runs

1. Deploy Tier 2 on Elysium testnet (`docs/DEPLOY.md`) and Tier 1 on HyperCore testnet
   (`scripts/hip3-deploy.ts --route own --dex <name> --send`).
2. Start `api`, `worker` and `hc` with `DRY_RUN=0` against the testnets.
3. Every day at 00:05 UTC: `bun scripts/soak-report.ts` writes `soak/<date>.json` (last 24 h plus
   the running 14-day window) and prints the verdict.
4. Day 14 passes when `zeroWrongUpdates` and `allWithin15min` are both true for the whole window.
   Any failure: fix first, then restart the 14 days ("Fix before marketing").
