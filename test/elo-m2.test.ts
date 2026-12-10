import { describe, expect, test } from "bun:test";
import { nflDelta, nbaDelta, nflM, nbaM } from "../src/elo/us.ts";
import { tennisDelta, tennisK, tennisM, tennisCounts } from "../src/elo/tennis.ts";
import { cricketDelta, cricketM, cricketLadder } from "../src/elo/cricket.ts";
import { RatingBook } from "../src/elo/engine.ts";
import { tennisRule } from "../src/elo/rules/index.ts";

/** Hand-checked rating changes and sport status rules (B§3, B§4). */
describe("NFL", () => {
  test("1500 v 1500, home wins 24-17", () => {
    // E = 1/(1+10^(-48/400)) = 1/(1+0.758578) = 0.568641
    // M = ln(7+1)·2.2/(0·0.001+2.2) = ln 8 = 2.079442
    // ΔR = 20·2.079442·(1−0.568641) = 17.93970
    expect(nflDelta(1500, 1500, { homeScore: 24, awayScore: 17, status: "final" })!.home).toBeCloseTo(17.9397, 4);
  });
  test("overtime counts normally", () => {
    const a = nflDelta(1550, 1500, { homeScore: 27, awayScore: 24, status: "final_aet" })!;
    const b = nflDelta(1550, 1500, { homeScore: 27, awayScore: 24, status: "final" })!;
    expect(a.home).toBe(b.home);
  });
  test("M uses winner minus loser rating", () => {
    // favourite (1600) beats underdog (1500) by 10: ln 11 · 2.2 / (100·0.001 + 2.2)
    expect(nflM(10, 1600, 1500)).toBeCloseTo((Math.log(11) * 2.2) / 2.3, 12);
  });
  test("tie: PD = 0 → M = 0 → no move (N-025)", () => {
    expect(nflDelta(1600, 1500, { homeScore: 20, awayScore: 20, status: "final" })!.home).toBeCloseTo(0, 12);
  });
  test("forfeit at the official margin; postponed no change", () => {
    expect(nflDelta(1500, 1500, { homeScore: 2, awayScore: 0, status: "awarded" })!.home).toBeCloseTo(20 * Math.log(3) * (1 - 0.568641), 4);
    expect(nflDelta(1500, 1500, { homeScore: null, awayScore: null, status: "postponed" })).toBeNull();
  });
});

describe("NBA", () => {
  test("1600 home loses 101-110 to 1500", () => {
    // E_home = 1/(1+10^((1500−1600−100)/400)) = 1/(1+10^-0.5) = 0.759747
    // winner 1500, loser 1600: ΔElo_W = −100; M = (9+3)^0.8/(7.5−0.6) = 7.300372/6.9 = 1.058025
    // ΔR_home = 20·1.058025·(0−0.759747) = −16.07662
    expect(nbaDelta(1600, 1500, { homeScore: 101, awayScore: 110, status: "final" })!.home).toBeCloseTo(-16.07662, 4);
    expect(nbaM(9, 1500, 1600)).toBeCloseTo(Math.pow(12, 0.8) / 6.9, 12);
  });
  test("overtime counts normally", () => {
    expect(nbaDelta(1500, 1500, { homeScore: 120, awayScore: 118, status: "final_aet" })!.home).toBeGreaterThan(0);
  });
});

describe("tennis", () => {
  const pre = { homeOverall: 1500, homeSurface: 1500, awayOverall: 1500, awaySurface: 1500, homeN: 0, awayN: 0 };
  test("K = 250/(n+5)^0.4; new players, 2-0 in sets", () => {
    // K(0) = 250/5^0.4 = 131.32639; M = 1 + min(0.1·2, 0.2) = 1.2; E = 0.5
    // ΔR = 131.32639·1.2·0.5 = 78.79583
    expect(tennisK(0)).toBeCloseTo(131.32639, 4);
    expect(tennisDelta(pre, { homeScore: 2, awayScore: 0, status: "final" })!.home).toBeCloseTo(78.79583, 4);
  });
  test("set bonus capped at +0.2", () => {
    expect([tennisM(2, 1), tennisM(2, 0), tennisM(3, 0), tennisM(3, 2), tennisM(1, 1)]).toEqual([1.1, 1.2, 1.2, 1.1, 1]);
  });
  test("each player uses own K (career matches)", () => {
    const d = tennisDelta({ ...pre, homeN: 95 }, { homeScore: 2, awayScore: 1, status: "final" })!;
    expect(d.home).toBeCloseTo((250 / Math.pow(100, 0.4)) * 1.1 * 0.5, 9);
    expect(d.away).toBeCloseTo(-131.32639 * 1.1 * 0.5, 4);
  });
  test("50/50 blend of overall and surface in E", () => {
    // home: overall 1600, surface 1400 → 1500; away 1500/1500 → E = 0.5
    const d = tennisDelta({ ...pre, homeOverall: 1600, homeSurface: 1400 }, { homeScore: 2, awayScore: 0, status: "final" })!;
    expect(d.home).toBeCloseTo(78.79583, 4);
  });
  test("walkover ignored; retirement counts only with ≥ 1 completed set", () => {
    expect(tennisCounts({ homeScore: null, awayScore: null, status: "walkover" })).toBe(false);
    expect(tennisDelta(pre, { homeScore: 0, awayScore: 0, status: "retired_home" })).toBeNull();
    const d = tennisDelta(pre, { homeScore: 1, awayScore: 1, status: "retired_away" })!;
    expect(d.away).toBeCloseTo(131.32639 * 1 * 0.5, 4); // away advanced, set margin 0 → M = 1
    expect(tennisDelta(pre, { homeScore: 1, awayScore: 0, status: "retired_home" })!.home).toBeCloseTo(131.32639 * 1.1 * 0.5, 4);
  });
  test("rule updates overall and surface ladders and counts career matches", () => {
    const book = new RatingBook({ ten: tennisRule });
    book.applyResult("ten:atp-clay:2026-05-01:atp-a-a:atp-b-b", { homeScore: 2, awayScore: 0, status: "final" }, new Date());
    expect(book.get("ten:atp-a-a")).toBeCloseTo(1500 + 78.79583, 4);
    expect(book.get("ten:atp-a-a@clay")).toBeCloseTo(1500 + 78.79583, 4);
    expect(book.get("ten:atp-a-a@hard")).toBe(1500);
    expect(book.matchCount("ten:atp-a-a")).toBe(1);
    book.applyResult("ten:atp-hard:2026-05-08:atp-a-a:atp-c-c", { homeScore: null, awayScore: null, status: "walkover" }, new Date());
    expect(book.matchCount("ten:atp-a-a")).toBe(1);
  });
});

describe("cricket", () => {
  test("home wins by 25 runs: M = 1 + 0.5·(25/50) = 1.25", () => {
    // E = 1/(1+10^(-50/400)) = 1/(1+0.749894) = 0.571463; ΔR = 24·1.25·(1−0.571463) = 12.85611
    expect(cricketDelta(1500, 1500, { homeScore: 180, awayScore: 155, status: "final_home_runs:25" })!.home).toBeCloseTo(12.85611, 4);
  });
  test("away wins by 10 wickets: M = 1.5; capped margin", () => {
    expect(cricketDelta(1500, 1500, { homeScore: 120, awayScore: 121, status: "final_away_wkts:10" })!.home).toBeCloseTo(-20.57267, 4);
    expect(cricketM({ runs: 200 })).toBe(1.5);
    expect(cricketM({ wickets: 3 })).toBeCloseTo(1.15, 12);
  });
  test("no result: no change; tie / super over: official result", () => {
    expect(cricketDelta(1500, 1500, { homeScore: null, awayScore: null, status: "no_result" })).toBeNull();
    expect(cricketDelta(1500, 1500, { homeScore: 160, awayScore: 160, status: "final_so_home" })!.home).toBeCloseTo(10.28489, 4);
    expect(cricketDelta(1500, 1500, { homeScore: 160, awayScore: 160, status: "final_tie" })!.home).toBeCloseTo(-1.71511, 4);
    expect(cricketDelta(1500, 1500, { homeScore: 300, awayScore: 280, status: "final_draw" })!.home).toBeCloseTo(-1.71511, 4);
  });
  test("separate ladders", () => {
    expect(cricketLadder("ipl")).toBe("t20-franchise");
    expect(cricketLadder("intl-t20")).toBe("international");
    expect(cricketLadder("intl-test")).toBe("international");
  });
});
