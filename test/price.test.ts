import { describe, expect, test } from "bun:test";
import { clampStep, formPrice, ScaleSchedule, stepsToConverge } from "../src/price/price-map.ts";
import { regressionStepDelta, regressTotal, footballRegressionDates, stepsBefore } from "../src/elo/regression.ts";
import { ELO } from "../src/spec/params.ts";

describe("price map (B§5)", () => {
  test("FormPrice = 100 · exp((R − 1500)/S)", () => {
    expect(formPrice(1500, 200)).toBe(100);
    expect(formPrice(1700, 200)).toBeCloseTo(100 * Math.E, 9);
    expect(formPrice(1100, 400)).toBeCloseTo(100 / Math.E, 9);
  });

  test("±15% clamp per update", () => {
    expect(clampStep(100, 130)).toBeCloseTo(115, 9);
    expect(clampStep(100, 60)).toBeCloseTo(85, 9);
    expect(clampStep(100, 110)).toBe(110);
    expect(clampStep(null, 250)).toBe(250);
  });

  test("a larger true move converges to the true value", () => {
    expect(stepsToConverge(100, 200)).toBe(5); // 1.15^4 = 1.749 < 2 ≤ 1.15^5
    expect(stepsToConverge(100, 50)).toBe(5); // 0.85^4 = 0.522 > 0.5 ≥ 0.85^5
    let px = 100;
    for (let i = 0; i < 5; i++) px = clampStep(px, 200);
    expect(px).toBe(200);
  });

  test("S changes only at a season boundary with 14 days' notice", () => {
    const start = new Date("2027-08-01T00:00:00Z");
    const sched = new ScaleSchedule(() => [start]);
    expect(() => sched.schedule({ sport: "fb", scale: 220, effectiveAt: new Date("2027-08-02T00:00:00Z"), announcedAt: new Date("2027-01-01") })).toThrow(/boundary/);
    expect(() => sched.schedule({ sport: "fb", scale: 220, effectiveAt: start, announcedAt: new Date("2027-07-19T00:00:01Z") })).toThrow(/14 days/);
    sched.schedule({ sport: "fb", scale: 220, effectiveAt: start, announcedAt: new Date("2027-07-18T00:00:00Z") });
    expect(sched.scaleAt("fb", new Date("2027-07-31T23:59:59Z"))).toBe(200);
    expect(sched.scaleAt("fb", start)).toBe(220);
    expect(sched.scaleAt("nba", start)).toBe(500);
  });
});

describe("off-season regression (B§4)", () => {
  test("football: 10% toward 1500 over 7 daily steps in July", () => {
    expect(regressionStepDelta(1600, ELO.fb.regression)).toBeCloseTo(-10 / 7, 12);
    expect(regressTotal(1600, ELO.fb.regression)).toBeCloseTo(1590, 9);
    expect(regressTotal(1400, ELO.fb.regression)).toBeCloseTo(1410, 9);
    expect(footballRegressionDates(2027).map((d) => d.toISOString().slice(0, 10))).toEqual([
      "2027-07-01", "2027-07-02", "2027-07-03", "2027-07-04", "2027-07-05", "2027-07-06", "2027-07-07",
    ]);
  });

  test("NFL: 1/3 toward 1505 over 7 steps before Week 1", () => {
    expect(regressTotal(1700, ELO.nfl.regression)).toBeCloseTo(1635, 9);
    const d = stepsBefore(new Date("2027-09-09T00:20:00Z"), 7).map((x) => x.toISOString().slice(0, 10));
    expect(d).toEqual(["2027-09-02", "2027-09-03", "2027-09-04", "2027-09-05", "2027-09-06", "2027-09-07", "2027-09-08"]);
  });

  test("NBA: 1/4 toward 1505 over 7 steps before tip-off", () => {
    expect(regressTotal(1305, ELO.nba.regression)).toBeCloseTo(1355, 9);
  });
});
