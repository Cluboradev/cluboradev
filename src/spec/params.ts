/**
 * Every numeric parameter from the CLUBORA spec, in one place.
 * Section references are to docs/spec/Clubora_Backend.md (B§n) and
 * docs/spec/Clubora_Overview.md (O "heading"). test/spec-check.test.ts
 * asserts every value here against the spec text values.
 */

export const SPORTS = ["fb", "nfl", "nba", "ten", "cri"] as const;
export type Sport = (typeof SPORTS)[number];

/** B§3 results pipeline */
export const RESULTS = {
  minSourcesPerSport: 3, // "At least 3 independent public sources per sport"
  quorumAgree: 2, // "must match in 2 of 3 sources"
  quorumOf: 3,
  confirmWindowMs: 10 * 60 * 1000, // "wait 10 minutes after quorum"
  footballShootoutBonus: 0.1, // "a shoot-out win counts as a draw plus a 0.1 bonus"
  footballAwardedScore: [3, 0] as const, // "Apply as a 3-0 (football)"
  tennisRetirementMinSets: 1, // "Counts only if >= 1 set was completed"
} as const;

/** B§1 match-state */
export const MATCH_STATES = ["scheduled", "live", "final", "abandoned", "awarded"] as const;
export type MatchState = (typeof MATCH_STATES)[number];

/** B§4 rating engine */
export const ELO = {
  initialRating: 1500, // see SPEC_NOTES N-010 (new entities)
  fb: {
    kLeague: 20,
    kCup: 25, // Champions League, domestic cups
    hfa: 65,
    // M: 1 if goal diff <= 1; 1.5 if 2; (11 + d)/8 if >= 3
    regression: { fraction: 0.1, target: 1500, steps: 7, month: 7 /* July */ },
  },
  nfl: {
    k: 20,
    hfa: 48,
    // M = ln(|PD|+1) * 2.2 / ((ELO_W - ELO_L)*0.001 + 2.2)
    movA: 2.2,
    movB: 0.001,
    regression: { fraction: 1 / 3, target: 1505, steps: 7 },
  },
  nba: {
    k: 20,
    hfa: 100,
    // M = (MOV+3)^0.8 / (7.5 + 0.006*dElo_W)
    movAdd: 3,
    movExp: 0.8,
    movBase: 7.5,
    movSlope: 0.006,
    regression: { fraction: 1 / 4, target: 1505, steps: 7 },
  },
  ten: {
    // K = 250/(n+5)^0.4, n = career matches
    kNum: 250,
    kOffset: 5,
    kExp: 0.4,
    hfa: 0,
    setBonusPerSet: 0.1,
    setBonusMax: 0.2,
    overallWeight: 0.5, // 50/50 blend of overall and surface rating
    surfaceWeight: 0.5,
    regression: null, // "None"
  },
  cri: {
    k: 24,
    hfa: 50,
    // M = 1 + 0.5*min(margin_norm, 1); runs / 50, or wickets / 10
    marginWeight: 0.5,
    runsNorm: 50,
    wicketsNorm: 10,
    ladders: ["t20-franchise", "international"] as const,
    regression: null,
  },
  seedingMinSeasons: 10, // "replaying at least 10 seasons of history"
} as const;

/** B§5 price map */
export const PRICE = {
  base: 100,
  center: 1500,
  scale: { fb: 200, nfl: 400, nba: 500, ten: 400, cri: 300 } as Record<Sport, number>,
  targetTypicalMove: { fb: 0.05, nfl: 0.06, nba: 0.02, ten: 0.04, cri: 0.04 } as Record<Sport, number>,
  scaleChangeNoticeDays: 14,
  perUpdateClamp: 0.15, // +/-15%
  hip3SlashingReviewThreshold: 0.5, // context only: "HIP-3's 50% slashing-review threshold"
} as const;

/** B§6 HIP-3 configuration (Tier 1) */
export const HIP3 = {
  margin: "isolated" as const,
  maxLeverage: 3,
  oiCapPerClubUsd: 750_000,
  oiCapMonthlyRaise: 0.5, // +50%/month
  oiCapRaiseMinDepthMultiple: 3, // depth >= 3x cap
  fundingMultiplier: 0.25,
  oraclePushIntervalMs: 3_000,
  haltReasons: ["dissolved", "expelled"] as const,
} as const;

/** B§2 deployment order */
export const DEPLOY = {
  tier2Markets: 300, // "about 300"
  tier1MaxMarkets: 15, // "Up to 15 flagship markets"
  launch: {
    operatorBondHype: 1_000,
    minPoolHype: 500_000,
    freeListings: 3,
    auctionFloorHype: 500, // "about 500 HYPE"
    unwindDays: 7,
    minLinkAgeDays: 183,
  },
  promotionVolumeWindowDays: 30,
} as const;

/** B§7 Elysium engine (Tier 2) */
export const TIER2 = {
  maxLeverage: 2,
  maxLeverage1e2: 200,
  liquidationBountyBps: 100, // 1% of remaining margin
  timelockSeconds: 48 * 3600,
  withdrawWindowMaxSeconds: 15 * 60,
  maxClubExposureBpsOfNav: 200, // 2%
  maxSportExposureBpsOfNav: 2_500, // 25%
  openingFeeBps: 8, // 0.08%
} as const;

/** O "Token": fee routing 80 / 10 / 5 / 5 */
export const FEE_SPLIT_BPS = {
  operationsAndInsurance: 8_000,
  treasury: 1_000,
  stakerRebates: 500,
  buybackAndBurn: 500,
} as const;

/** O "At a glance" */
export const CHAINS = {
  elysiumMainnet: 99901,
  elysiumTestnet: 99801, // given in the build prompt, not in the spec (SPEC_NOTES N-003)
} as const;

/** O "What it trades" coverage */
export const COVERAGE = {
  fbClubs: 96,
  fbLeagues: ["EPL", "LALIGA", "BUND", "SERIEA", "LIGUE1"] as const,
  nflTeams: 32,
  nbaTeams: 30,
  atpTop: 50,
  wtaTop: 50,
  iplFranchises: 10,
  cricketFullMembers: 12,
} as const;

/** O "Kill criteria" day 14 (used by the M5 soak) */
export const SOAK = {
  days: 14,
  maxWrongUpdates: 0,
  maxResultLatencyMs: 15 * 60 * 1000, // every result update <= 15 min after full time
} as const;
