import { describe, expect, test } from "bun:test";
import { replayFootball } from "../src/history/replay.ts";
import { loadFootballHistory } from "../src/history/football.ts";
import { FB_CLUBS_2026_27, fbClubId } from "../src/registry/fb.ts";
import { ELO, COVERAGE } from "../src/spec/params.ts";
import golden from "./golden/fb-replay.json";

const hist = loadFootballHistory();
const r = replayFootball(hist.matches, true);

describe("football seeding replay (B§4 Seeding, M1)", () => {
  test("covers at least 10 completed seasons", () => {
    const complete = hist.seasons.filter((s) => s !== "2627");
    expect(complete.length).toBeGreaterThanOrEqual(ELO.seedingMinSeasons);
    expect(r.firstDate).toBe("2016-08-12");
    expect(r.matchesApplied).toBe(hist.matches.length);
    expect(hist.matches.length).toBeGreaterThan(19_000);
  });

  test("all 96 covered clubs end with a rating", () => {
    expect(FB_CLUBS_2026_27.length).toBe(COVERAGE.fbClubs);
    for (const c of FB_CLUBS_2026_27) expect(r.book.has(fbClubId(c.fd))).toBe(true);
  });

  test("July regression ran 7 steps a year (2017–2026)", () => {
    expect(r.regressionSteps).toBe(70);
    const steps = r.changes.filter((c) => c.resultId.startsWith("regress:fb:2026-07-0"));
    expect(new Set(steps.map((c) => c.resultId)).size).toBe(7);
  });

  test("ratings stay zero-sum around 1500", () => {
    const all = [...r.book.all().values()];
    expect(all.reduce((a, b) => a + b, 0) / all.length).toBeCloseTo(1500, 6);
  });

  test("hand-checked first update of the replay", () => {
    // 2016-08-12 Ligue 1, Bastia 0-1 Paris SG, both unrated (1500):
    // ΔR_home = 20·1·(0 − 0.592466) = −11.849325
    const first = r.changes.slice(0, 2);
    expect(first[0]!.resultId).toBe("fb:LIGUE1:2016-08-12:bastia:paris-sg");
    expect(first[0]!.after - first[0]!.before).toBeCloseTo(-11.849325, 5);
    expect(first[1]!.after - first[1]!.before).toBeCloseTo(11.849325, 5);
  });

  test("deterministic: matches the committed golden snapshot", () => {
    const snap = Object.fromEntries(Object.keys(golden.ratings).map((k) => [k, r.book.get(k)]));
    for (const [k, v] of Object.entries(golden.ratings)) expect(snap[k]).toBeCloseTo(v as number, 8);
    expect(r.matchesApplied).toBe(golden.matches);
  });

  test("typical Form Price move per result is in the published 2–7% band (O)", () => {
    const mv = r.changes.filter((c) => !c.resultId.startsWith("regress")).map((c) => Math.abs(Math.exp((c.after - c.before) / 200) - 1)).sort((a, b) => a - b);
    const median = mv[mv.length >> 1]!;
    expect(median).toBeGreaterThan(0.02);
    expect(median).toBeLessThan(0.07);
  });
});
