import { describe, expect, test } from "bun:test";
import { ELO, PRICE, RESULTS, HIP3, TIER2, FEE_SPLIT_BPS, DEPLOY, COVERAGE, CHAINS, MATCH_STATES, SOAK } from "../src/spec/params.ts";
import { footballM } from "../src/elo/football.ts";
import { readFileSync } from "node:fs";

/**
 * SPEC CHECK: every key parameter against the spec values. Expected values are typed in from
 * the spec text, and the spec text itself is checked to still say them.
 */
// The spec documents stay in the private repo (publish-exclude.txt): in the public copy the
// spec-text checks are skipped, and every value check below still runs.
const HAVE_SPEC = await Bun.file(new URL("../docs/spec/Clubora_Backend.md", import.meta.url)).exists();
const B = HAVE_SPEC ? await Bun.file(new URL("../docs/spec/Clubora_Backend.md", import.meta.url)).text() : "";
const O = HAVE_SPEC ? await Bun.file(new URL("../docs/spec/Clubora_Overview.md", import.meta.url)).text() : "";

describe.skipIf(!HAVE_SPEC)("spec text still states the values checked below", () => {
  for (const s of [
    "| Football | 20 (league), 25 (Champions League, domestic cups) | 65 | 1 if goal diff ≤ 1; 1.5 if 2; (11 + d)/8 if ≥ 3 | Regress 10% toward 1500, applied over 7 daily steps in July |",
    "| NFL | 20 | 48 | ln(\\|PD\\|+1) · 2.2 / ((ELO_W − ELO_L)·0.001 + 2.2) | Regress 1/3 toward 1505, over 7 steps before Week 1 |",
    "| NBA | 20 | 100 | (MOV+3)^0.8 / (7.5 + 0.006·ΔElo_W) | Regress 1/4 toward 1505, over 7 steps before tip-off |",
    "| Tennis | 250/(n+5)^0.4 (n = career matches) | 0 | 1 (sets-based bonus: +0.1 per set margin, max 0.2) | None; 50/50 blend of overall and surface rating |",
    "| Cricket | 24 | 50 | 1 + 0.5·min(margin_norm, 1) (runs ÷ 50, or wickets ÷ 10) | Separate T20-franchise and international ladders |",
    "S: football 200 · NFL 400 · NBA 500 · tennis 400 · cricket 300",
    "with 14 days' notice",
    "**Per-update clamp: ±15%.**",
    "quorum (2-of-3 final score)",
    "confirm-window (10 min)",
    "| Margin | Isolated only |",
    "| Max leverage | 3x |",
    "| OI cap per club (launch) | $750k. Raised 50%/month if there have been no integrity flags and depth ≥ 3× cap. |",
    "| Funding multiplier | 0.25.",
    "| Oracle push | Every 3 s (unchanged value between results) |",
    "// ≤2x",
    "// keeper, bounty 1% of remaining margin",
    "UUPS behind a 48-hour timelock",
    "(≤15 min)",
    "Net exposure per club ≤ 2% of pool NAV.",
    "Per sport ≤ 25%.",
    "Opening fee 0.08%.",
  ]) test(s.slice(0, 60), () => expect(B).toContain(s));
  test("overview: fee split 80/10/5/5, Tier 2 at 2x, chain 99901", () => {
    expect(O).toContain("split 80 / 10 / 5 / 5");
    expect(O).toMatch(/About 300 markets \| 2x/);
    expect(O).toContain("chain ID 99901");
  });
});

describe("Elo parameters (B§4)", () => {
  test("football", () => {
    expect(ELO.fb.kLeague).toBe(20);
    expect(ELO.fb.kCup).toBe(25);
    expect(ELO.fb.hfa).toBe(65);
    expect([1, 2, 3, 5].map(footballM)).toEqual([1, 1.5, (11 + 3) / 8, (11 + 5) / 8]);
    expect(ELO.fb.regression).toEqual({ fraction: 0.1, target: 1500, steps: 7, month: 7 });
  });
  test("NFL", () => {
    expect(ELO.nfl.k).toBe(20);
    expect(ELO.nfl.hfa).toBe(48);
    expect([ELO.nfl.movA, ELO.nfl.movB]).toEqual([2.2, 0.001]);
    expect(ELO.nfl.regression).toEqual({ fraction: 1 / 3, target: 1505, steps: 7 });
  });
  test("NBA", () => {
    expect(ELO.nba.k).toBe(20);
    expect(ELO.nba.hfa).toBe(100);
    expect([ELO.nba.movAdd, ELO.nba.movExp, ELO.nba.movBase, ELO.nba.movSlope]).toEqual([3, 0.8, 7.5, 0.006]);
    expect(ELO.nba.regression).toEqual({ fraction: 1 / 4, target: 1505, steps: 7 });
  });
  test("tennis", () => {
    expect([ELO.ten.kNum, ELO.ten.kOffset, ELO.ten.kExp]).toEqual([250, 5, 0.4]);
    expect(ELO.ten.hfa).toBe(0);
    expect([ELO.ten.setBonusPerSet, ELO.ten.setBonusMax]).toEqual([0.1, 0.2]);
    expect([ELO.ten.overallWeight, ELO.ten.surfaceWeight]).toEqual([0.5, 0.5]);
    expect(ELO.ten.regression).toBeNull();
  });
  test("cricket", () => {
    expect(ELO.cri.k).toBe(24);
    expect(ELO.cri.hfa).toBe(50);
    expect([ELO.cri.marginWeight, ELO.cri.runsNorm, ELO.cri.wicketsNorm]).toEqual([0.5, 50, 10]);
    expect([...ELO.cri.ladders]).toEqual(["t20-franchise", "international"]);
  });
  test("seeding ≥ 10 seasons", () => expect(ELO.seedingMinSeasons).toBe(10));
});

describe("price map (B§5)", () => {
  test("scales, clamp, notice", () => {
    expect(PRICE.scale).toEqual({ fb: 200, nfl: 400, nba: 500, ten: 400, cri: 300 });
    expect(PRICE.perUpdateClamp).toBe(0.15);
    expect(PRICE.scaleChangeNoticeDays).toBe(14);
    expect([PRICE.base, PRICE.center]).toEqual([100, 1500]);
  });
});

describe("results pipeline (B§3)", () => {
  test("quorum 2-of-3, confirm window 10 min, ≥3 sources", () => {
    expect([RESULTS.quorumAgree, RESULTS.quorumOf]).toEqual([2, 3]);
    expect(RESULTS.confirmWindowMs).toBe(10 * 60 * 1000);
    expect(RESULTS.minSourcesPerSport).toBe(3);
    expect(RESULTS.footballShootoutBonus).toBe(0.1);
    expect([...RESULTS.footballAwardedScore]).toEqual([3, 0]);
    expect([...MATCH_STATES]).toEqual(["scheduled", "live", "final", "abandoned", "awarded"]);
  });
});

describe("HIP-3 Tier 1 (B§6)", () => {
  test("isolated / 3x / $750k / 0.25 / 3 s", () => {
    expect(HIP3.margin).toBe("isolated");
    expect(HIP3.maxLeverage).toBe(3);
    expect(HIP3.oiCapPerClubUsd).toBe(750_000);
    expect(HIP3.oiCapMonthlyRaise).toBe(0.5);
    expect(HIP3.oiCapRaiseMinDepthMultiple).toBe(3);
    expect(HIP3.fundingMultiplier).toBe(0.25);
    expect(HIP3.oraclePushIntervalMs).toBe(3000);
    expect([...HIP3.haltReasons]).toEqual(["dissolved", "expelled"]);
  });
});

describe("Elysium Tier 2 (B§7)", () => {
  test("2x, 2% per club, 25% per sport, 0.08% fee, 1% bounty, 48 h timelock, ≤15 min window", () => {
    expect(TIER2.maxLeverage).toBe(2);
    expect(TIER2.maxLeverage1e2).toBe(200);
    expect(TIER2.maxClubExposureBpsOfNav).toBe(200);
    expect(TIER2.maxSportExposureBpsOfNav).toBe(2500);
    expect(TIER2.openingFeeBps).toBe(8);
    expect(TIER2.liquidationBountyBps).toBe(100);
    expect(TIER2.timelockSeconds).toBe(48 * 3600);
    expect(TIER2.withdrawWindowMaxSeconds).toBe(15 * 60);
  });
});

describe("token and deployment (O, B§2)", () => {
  test("fee split 80/10/5/5", () => {
    expect(FEE_SPLIT_BPS).toEqual({ operationsAndInsurance: 8000, treasury: 1000, stakerRebates: 500, buybackAndBurn: 500 });
    expect(Object.values(FEE_SPLIT_BPS).reduce((a, b) => a + b, 0)).toBe(10_000);
  });
  test("Launch facts and coverage", () => {
    expect(DEPLOY.launch).toEqual({ operatorBondHype: 1000, minPoolHype: 500_000, freeListings: 3, auctionFloorHype: 500, unwindDays: 7, minLinkAgeDays: 183 });
    expect(DEPLOY.tier1MaxMarkets).toBe(15);
    expect(DEPLOY.promotionVolumeWindowDays).toBe(30);
    expect(COVERAGE).toMatchObject({ fbClubs: 96, nflTeams: 32, nbaTeams: 30, atpTop: 50, wtaTop: 50, iplFranchises: 10, cricketFullMembers: 12 });
    expect(CHAINS.elysiumMainnet).toBe(99901);
    expect(SOAK).toEqual({ days: 14, maxWrongUpdates: 0, maxResultLatencyMs: 15 * 60 * 1000 });
  });
});

describe("Elysium contracts carry the same values (B§7)", () => {
  const engine = readFileSync(new URL("../contracts/src/PerpEngine.sol", import.meta.url), "utf8");
  const pool = readFileSync(new URL("../contracts/src/LiquidityPool.sol", import.meta.url), "utf8");
  const deploy = readFileSync(new URL("../contracts/script/DeployTier2.s.sol", import.meta.url), "utf8");
  const constant = (src: string, name: string) => {
    const m = new RegExp(`constant ${name} = ([0-9_]+(?: (?:minutes|hours))?)`).exec(src);
    if (!m) throw new Error(`missing ${name}`);
    const [n, unit] = m[1]!.split(" ");
    return Number(n!.replaceAll("_", "")) * (unit === "minutes" ? 60 : unit === "hours" ? 3600 : 1);
  };
  test("leverage ≤ 2x, fee 0.08%, bounty 1%, 2% club, 25% sport", () => {
    expect(constant(engine, "MAX_LEVERAGE_1E2")).toBe(TIER2.maxLeverage1e2);
    expect(constant(engine, "OPEN_FEE_BPS")).toBe(TIER2.openingFeeBps);
    expect(constant(engine, "LIQUIDATION_BOUNTY_BPS")).toBe(TIER2.liquidationBountyBps);
    expect(constant(engine, "MAX_CLUB_EXPOSURE_BPS")).toBe(TIER2.maxClubExposureBpsOfNav);
    expect(constant(engine, "MAX_SPORT_EXPOSURE_BPS")).toBe(TIER2.maxSportExposureBpsOfNav);
    expect(constant(engine, "BPS")).toBe(10_000);
  });
  test("withdrawal window ≤ 15 minutes; timelock 48 hours on mainnet; chains 99801/99901", () => {
    expect(constant(pool, "MAX_WINDOW")).toBe(TIER2.withdrawWindowMaxSeconds);
    // mainnet: exactly 48 hours, anything else refused; test chains use the test-only setting (N-085)
    expect(constant(deploy, "MAINNET_TIMELOCK_DELAY")).toBe(TIER2.timelockSeconds);
    expect(deploy).toContain('require(d == MAINNET_TIMELOCK_DELAY, "mainnet timelock must be 48 hours")');
    expect(deploy).toContain("new TimelockController(timelockDelay(), proposers");
    expect(TIER2.timelockSeconds).toBe(48 * 3600);
    expect(constant(deploy, "TESTNET")).toBe(CHAINS.elysiumTestnet);
    expect(constant(deploy, "MAINNET")).toBe(CHAINS.elysiumMainnet);
    expect(Object.values(CHAINS)).toEqual([99901, 99801]); // the test-only target is not a spec chain (N-084)
  });
});

describe("FeeRouter carries the 80 / 10 / 5 / 5 split (O)", () => {
  const router = readFileSync(new URL("../contracts/src/FeeRouter.sol", import.meta.url), "utf8");
  const c = (n: string) => Number(new RegExp(`constant ${n} = ([0-9_]+)`).exec(router)![1]!.replaceAll("_", ""));
  test("split constants match", () => {
    expect(c("OPERATIONS_AND_INSURANCE_BPS")).toBe(FEE_SPLIT_BPS.operationsAndInsurance);
    expect(c("TREASURY_BPS")).toBe(FEE_SPLIT_BPS.treasury);
    expect(c("STAKER_REBATES_BPS")).toBe(FEE_SPLIT_BPS.stakerRebates);
    expect(c("BUYBACK_AND_BURN_BPS")).toBe(FEE_SPLIT_BPS.buybackAndBurn);
  });
});
