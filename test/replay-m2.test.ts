import { describe, expect, test } from "bun:test";
import { loadNflHistory, loadNbaHistory, loadTennisHistory, loadCricketHistory } from "../src/history/sports.ts";
import { replaySport } from "../src/history/replay-sport.ts";
import { NFL_TEAMS, NBA_TEAMS } from "../src/registry/us.ts";
import { CRI_TEAMS, IPL_TEAMS, CRI_NATIONS } from "../src/registry/cri.ts";
import { tennisCoverage } from "../src/registry/ten.ts";
import { parseFixtureId } from "../src/domain/fixture-id.ts";
import { expected } from "../src/elo/core.ts";
import { COVERAGE, ELO, PRICE } from "../src/spec/params.ts";
import golden from "./golden/m2-replay.json";

const medianMove = (changes: { series: string; before: number; after: number; resultId: string }[], S: number) => {
  const mv = changes.filter((c) => !c.resultId.startsWith("regress") && !c.series.includes("@")).map((c) => Math.abs(Math.exp((c.after - c.before) / S) - 1)).sort((a, b) => a - b);
  return mv[mv.length >> 1]!;
};

describe("NFL replay", () => {
  const h = loadNflHistory();
  const r = replaySport("nfl", h.matches, h.seasonStarts, true);
  test("≥ 10 completed seasons, all 32 teams, 7 regression steps before each Week 1", () => {
    expect(h.seasons.filter((s) => s !== "2026").length).toBeGreaterThanOrEqual(ELO.seedingMinSeasons);
    expect(NFL_TEAMS.length).toBe(COVERAGE.nflTeams);
    for (const t of NFL_TEAMS) expect(r.book.has(`nfl:${t.slug}`)).toBe(true);
    expect(r.regressionSteps).toBe((h.seasons.length - 1) * 7);
    const steps2026 = r.changes.filter((c) => c.resultId.startsWith("regress:nfl:2026-09-0")).map((c) => c.resultId);
    expect([...new Set(steps2026)]).toEqual(["regress:nfl:2026-09-02", "regress:nfl:2026-09-03", "regress:nfl:2026-09-04", "regress:nfl:2026-09-05", "regress:nfl:2026-09-06", "regress:nfl:2026-09-07", "regress:nfl:2026-09-08"]);
  });
  test("hand-checked first game: 2016-09-08 Denver 21-20 Carolina", () => {
    // 1500 v 1500: E = 0.568641; M = ln(2)·2.2/2.2 = 0.693147; ΔR = 20·0.693147·0.431359 = 5.97989
    const c = r.changes[0]!;
    expect(c.resultId).toBe("nfl:reg:2016-09-08:broncos:panthers");
    expect(c.after - c.before).toBeCloseTo(20 * Math.log(2) * (1 - expected(1500, 1500, 48)), 9);
    expect(c.after - c.before).toBeCloseTo(5.97989, 4);
  });
  test("typical move within the published band", () => {
    const m = medianMove(r.changes, PRICE.scale.nfl);
    expect(m).toBeGreaterThan(0.02);
    expect(m).toBeLessThan(0.07);
  });
});

describe("NBA replay", () => {
  const h = loadNbaHistory();
  const r = replaySport("nba", h.matches, h.seasonStarts, true);
  test("≥ 10 completed seasons, all 30 teams, regression before tip-off", () => {
    expect(h.seasons.length).toBeGreaterThanOrEqual(ELO.seedingMinSeasons + 1);
    expect(NBA_TEAMS.length).toBe(COVERAGE.nbaTeams);
    for (const t of NBA_TEAMS) expect(r.book.has(`nba:${t.slug}`)).toBe(true);
    expect(r.regressionSteps).toBe((h.seasons.length - 1) * 7);
  });
  test("hand-checked first game of the replay", () => {
    const m = h.matches[0]!;
    const c = r.changes[0]!;
    const hs = m.outcome.homeScore!;
    const as = m.outcome.awayScore!;
    // both 1500: E = 1/(1+10^(-100/400)) = 0.640065; M = (|MOV|+3)^0.8/7.5
    const e = 1 / (1 + Math.pow(10, -0.25));
    const d = 20 * (Math.pow(Math.abs(hs - as) + 3, 0.8) / 7.5) * ((hs > as ? 1 : 0) - e);
    expect(e).toBeCloseTo(0.640065, 6);
    expect(c.after - c.before).toBeCloseTo(d, 9);
  });
  test("typical move within the published band", () => {
    const m = medianMove(r.changes, PRICE.scale.nba);
    expect(m).toBeGreaterThan(0.005);
    expect(m).toBeLessThan(0.07);
  });
});

describe("tennis replay", () => {
  const h = loadTennisHistory();
  const r = replaySport("ten", h.matches, [], true);
  const cov = tennisCoverage(h.latestRank);
  test("ATP top 50 + WTA top 50 all rated, with surface ladders", () => {
    expect(cov.filter((c) => c.tour === "atp").length).toBe(COVERAGE.atpTop);
    expect(cov.filter((c) => c.tour === "wta").length).toBe(COVERAGE.wtaTop);
    for (const c of cov) expect(r.book.has(c.id)).toBe(true);
    expect([...r.book.all().keys()].some((k) => k.endsWith("@clay"))).toBe(true);
    expect(new Set(cov.map((c) => c.ticker)).size).toBe(cov.length);
  });
  test("walkovers and zero-set retirements never move ratings", () => {
    const ignored = new Set(h.matches.filter((m) => m.outcome.status === "walkover" || (m.outcome.status === "retired_home" && m.outcome.homeScore! + m.outcome.awayScore! === 0)).map((m) => m.fixtureId));
    expect(ignored.size).toBeGreaterThan(300);
    expect(r.changes.some((c) => ignored.has(c.resultId))).toBe(false);
  });
  test("11 seasons of data", () => {
    expect(new Set(h.matches.map((m) => m.date.slice(0, 4))).size).toBe(11);
  });
});

describe("cricket replay", () => {
  const h = loadCricketHistory();
  const r = replaySport("cri", h.matches, [], true);
  test("all 10 IPL franchises and 12 full members rated", () => {
    expect(IPL_TEAMS.length).toBe(COVERAGE.iplFranchises);
    expect(CRI_NATIONS.length).toBe(COVERAGE.cricketFullMembers);
    // Afghanistan has no matches in the Cricsheet men's international data (N-061): it is the
    // only covered team without seeding history and starts at 1500 until live results arrive
    expect(CRI_TEAMS.filter((t) => !r.book.has(`cri:${t.slug}`)).map((t) => t.slug)).toEqual(["afghanistan"]);
    expect(r.book.get("cri:afghanistan")).toBe(1500);
  });
  test("separate ladders: no fixture mixes a franchise and a national team", () => {
    for (const m of h.matches) {
      const k = parseFixtureId(m.fixtureId);
      if (k.comp === "ipl") expect(CRI_NATIONS.some((n) => n.slug === k.home || n.slug === k.away)).toBe(false);
      else expect(IPL_TEAMS.some((n) => n.slug === k.home || n.slug === k.away)).toBe(false);
    }
  });
  test("no-results never move ratings; ≥ 10 IPL seasons", () => {
    const nr = new Set(h.matches.filter((m) => m.outcome.status === "no_result").map((m) => m.fixtureId));
    expect(nr.size).toBeGreaterThan(0);
    expect(r.changes.some((c) => nr.has(c.resultId))).toBe(false);
    expect(new Set(h.matches.filter((m) => m.fixtureId.startsWith("cri:ipl")).map((m) => m.date.slice(0, 4))).size).toBeGreaterThanOrEqual(10);
  });
});

describe("deterministic golden snapshot", () => {
  test("ratings match the committed snapshot", () => {
    const all: Record<string, number> = {};
    const nfl = loadNflHistory();
    const nba = loadNbaHistory();
    for (const [book] of [
      [replaySport("nfl", nfl.matches, nfl.seasonStarts).book],
      [replaySport("nba", nba.matches, nba.seasonStarts).book],
      [replaySport("ten", loadTennisHistory().matches).book],
      [replaySport("cri", loadCricketHistory().matches).book],
    ] as const)
      for (const k of Object.keys(golden)) if (book.has(k)) all[k] = book.get(k);
    for (const [k, v] of Object.entries(golden)) expect(all[k]).toBeCloseTo(v as number, 8);
  });
});
