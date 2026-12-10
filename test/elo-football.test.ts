import { describe, expect, test } from "bun:test";
import { expected } from "../src/elo/core.ts";
import { footballDelta, footballK, footballM } from "../src/elo/football.ts";

/**
 * Golden tests: hand-checked rating changes (B§4, B§3). Derivations are written out so they can
 * be re-checked with a calculator.
 */
describe("football Elo — hand-checked golden values", () => {
  test("1500 v 1500, league, home wins 1-0", () => {
    // E = 1/(1+10^((1500-1500-65)/400)) = 1/(1+10^-0.1625) = 1/(1+0.687860) = 0.592466
    // ΔR = K·M·(S−E) = 20·1·(1−0.592466) = 8.150675
    expect(expected(1500, 1500, 65)).toBeCloseTo(0.592466, 6);
    const d = footballDelta("EPL", 1500, 1500, { homeScore: 1, awayScore: 0, status: "final" })!;
    expect(d.home).toBeCloseTo(8.150675, 5);
    expect(d.away).toBeCloseTo(-8.150675, 5);
  });

  test("1600 v 1500, Champions League, away wins 0-3", () => {
    // E = 1/(1+10^((1500-1600-65)/400)) = 1/(1+10^-0.4125) = 1/(1+0.386812) = 0.721078
    // K = 25 (Champions League), M = (11+3)/8 = 1.75
    // ΔR_home = 25·1.75·(0−0.721078) = −31.5472
    const d = footballDelta("UCL", 1600, 1500, { homeScore: 0, awayScore: 3, status: "final" })!;
    expect(d.home).toBeCloseTo(-31.547173, 5);
    expect(d.away).toBeCloseTo(31.547173, 5);
  });

  test("1450 v 1550, league, 2-2 draw", () => {
    // E = 1/(1+10^((1550-1450-65)/400)) = 1/(1+10^0.0875) = 1/(1+1.223207) = 0.449801
    // ΔR_home = 20·1·(0.5−0.449801) = 1.00398
    const d = footballDelta("SERIEA", 1450, 1550, { homeScore: 2, awayScore: 2, status: "final" })!;
    expect(d.home).toBeCloseTo(1.003987, 5);
  });

  test("shoot-out win = draw plus 0.1 bonus (1-1, home wins on penalties, UCL)", () => {
    // S = 0.5 + 0.1 = 0.6; ΔR_home = 25·1·(0.6−0.592466) = 0.188344
    const d = footballDelta("UCL", 1500, 1500, { homeScore: 1, awayScore: 1, status: "final_pens_home" })!;
    expect(d.home).toBeCloseTo(0.188344, 5);
    const d2 = footballDelta("UCL", 1500, 1500, { homeScore: 1, awayScore: 1, status: "final_pens_away" })!;
    // S = 0.4; ΔR_home = 25·(0.4−0.592466) = −4.81165
    expect(d2.home).toBeCloseTo(25 * (0.4 - 0.592466), 4);
  });

  test("leg won on the night but lost on penalties on aggregate is rated by its own score (N-008)", () => {
    const d = footballDelta("UCL", 1500, 1500, { homeScore: 0, awayScore: 1, status: "final_pens_away" })!;
    expect(d.home).toBeCloseTo(25 * (0 - 0.592466), 4);
  });

  test("2-goal margin uses M = 1.5", () => {
    // 20·1.5·(1−0.592466) = 12.226013
    expect(footballDelta("EPL", 1500, 1500, { homeScore: 2, awayScore: 0, status: "final" })!.home).toBeCloseTo(12.226013, 5);
  });

  test("away win 0-1 between two 1500 sides: −11.849325 for the home side", () => {
    expect(footballDelta("LIGUE1", 1500, 1500, { homeScore: 0, awayScore: 1, status: "final" })!.home).toBeCloseTo(-11.849325, 5);
  });

  test("extra time counts as a normal result", () => {
    const a = footballDelta("UCL", 1500, 1500, { homeScore: 2, awayScore: 1, status: "final_aet" })!;
    const b = footballDelta("UCL", 1500, 1500, { homeScore: 2, awayScore: 1, status: "final" })!;
    expect(a.home).toBe(b.home);
  });

  test("awarded = 3-0 to the favoured side (B§3)", () => {
    const a = footballDelta("EPL", 1500, 1500, { homeScore: 0, awayScore: 2, status: "awarded" })!;
    const b = footballDelta("EPL", 1500, 1500, { homeScore: 0, awayScore: 3, status: "final" })!;
    expect(a.home).toBe(b.home);
    expect(footballM(3)).toBe(1.75);
  });

  test("abandoned / postponed: no change", () => {
    expect(footballDelta("EPL", 1500, 1500, { homeScore: null, awayScore: null, status: "abandoned" })).toBeNull();
    expect(footballDelta("EPL", 1500, 1500, { homeScore: null, awayScore: null, status: "postponed" })).toBeNull();
  });

  test("K by competition and M table", () => {
    expect(footballK("EPL")).toBe(20);
    expect(footballK("UCL")).toBe(25);
    expect(footballK("CUP-FA")).toBe(25);
    expect([0, 1, 2, 3, 4, 7].map(footballM)).toEqual([1, 1, 1.5, 14 / 8, 15 / 8, 18 / 8]);
    expect(footballM(-2)).toBe(1.5);
  });
});
