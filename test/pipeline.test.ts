import { describe, expect, test } from "bun:test";
import { ResultsPipeline } from "../src/pipeline/pipeline.ts";
import { MemoryStore } from "../src/pipeline/store.ts";
import { MemoryHolds, MemoryPager } from "../src/pipeline/holds.ts";
import { RatingBook } from "../src/elo/engine.ts";
import { footballRule } from "../src/elo/rules/football.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";
import type { Fixture, Observation, ResultStatus } from "../src/domain/types.ts";

const F = "fb:EPL:2026-12-06:tottenham:arsenal";
const fixture: Fixture = { id: F, sport: "fb", home: "fb:tottenham", away: "fb:arsenal", startTs: new Date("2026-12-06T16:30:00Z"), status: "live" };
const t = (min: number) => new Date(Date.UTC(2026, 11, 6, 18, 0) + min * 60_000);
const ob = (source: string, hs: number | null, as: number | null, min: number, status: ResultStatus = "final"): Observation => ({
  fixtureId: F, source, homeScore: hs, awayScore: as, status, seenAt: t(min),
});
const sources = { fb: ["espn", "football-data.org", "thesportsdb"], nfl: [], nba: [], ten: [], cri: [] } as never;

function setup() {
  const store = new MemoryStore([fixture]);
  const holds = new MemoryHolds();
  const pager = new MemoryPager();
  const book = new RatingBook({ fb: footballRule });
  const p = new ResultsPipeline({ store, book, holds, pager, sources, scales: new ScaleSchedule(() => []) });
  return { store, holds, pager, book, p };
}

describe("results pipeline: quorum → confirm window → Elo → price", () => {
  test("disagreement holds both clubs and pages on-call once; quorum lifts it", async () => {
    const { p, holds, pager, store } = setup();
    await p.observe(ob("espn", 1, 1, 0));
    await p.observe(ob("football-data.org", 2, 1, 1));
    expect(await p.observe(ob("thesportsdb", 1, 2, 2))).toBe("hold");
    expect(await holds.isHeld("fb:tottenham")).toBe(true);
    expect(await holds.isHeld("fb:arsenal")).toBe(true);
    expect(pager.pages.length).toBe(1);
    await p.evaluate(F, t(3));
    expect(pager.pages.length).toBe(1);
    // a source corrects itself → quorum
    expect(await p.observe(ob("thesportsdb", 1, 1, 4))).toBe("record");
    expect(await holds.isHeld("fb:tottenham")).toBe(false);
    expect(store.results.get(F)!.quorumAt).toEqual(t(4));
  });

  test("applies 10 minutes after quorum with rating and Form Price rows", async () => {
    const { p, store, book } = setup();
    await p.observe(ob("espn", 1, 0, 0));
    await p.observe(ob("thesportsdb", 1, 0, 1));
    expect(await p.tick(t(10))).toBe(0); // 9 min after quorum
    expect(await p.tick(t(11))).toBe(1);
    expect(store.results.get(F)!.appliedAt).toEqual(t(11));
    expect(store.fixtures.get(F)!.status).toBe("final");
    const spurs = store.ratings.find((r) => r.clubId === "fb:tottenham")!;
    expect(spurs.rating).toBeCloseTo(1508.150675, 5);
    expect(spurs.formPrice).toBeCloseTo(100 * Math.exp(8.150675 / 200), 6);
    expect(spurs.resultId).toBe(F);
    expect(book.get("fb:arsenal")).toBeCloseTo(1491.849325, 5);
    expect(await p.tick(t(30))).toBe(0);
  });

  test("later official change (2-1 → awarded 0-3) lands as one correction with an audit note", async () => {
    const { p, store, book } = setup();
    await p.observe(ob("espn", 2, 1, 0));
    await p.observe(ob("thesportsdb", 2, 1, 0));
    await p.tick(t(10));
    await p.observe(ob("espn", 0, 3, 600, "awarded"));
    expect(await p.observe(ob("thesportsdb", 0, 3, 601, "awarded"))).toBe("record-correction");
    expect(store.results.get(F)!.note).toContain("official change: was 2-1 final, now 0-3 awarded");
    await p.tick(t(611));
    // net effect equals a 0-3 applied at the pre-match ratings (1500/1500): league K 20, M (11+3)/8 = 1.75
    const expectHome = 20 * 1.75 * (0 - 0.592466);
    expect(book.get("fb:tottenham") - 1500).toBeCloseTo(expectHome, 4);
    const rows = store.ratings.filter((r) => r.clubId === "fb:tottenham");
    expect(rows.map((r) => r.resultId)).toEqual([F, `${F}#c1`]);
  });

  test("abandoned: no change; later replayed result applies normally", async () => {
    const { p, store, book } = setup();
    await p.observe(ob("espn", null, null, 0, "abandoned"));
    await p.observe(ob("football-data.org", null, null, 0, "abandoned"));
    await p.tick(t(10));
    expect(store.fixtures.get(F)!.status).toBe("abandoned");
    expect(store.ratings.length).toBe(0);
    expect(store.results.get(F)!.note).toContain("no rating change");
    await p.observe(ob("espn", 1, 0, 2000));
    await p.observe(ob("football-data.org", 1, 0, 2001));
    await p.tick(t(2011));
    expect(book.get("fb:tottenham")).toBeCloseTo(1508.150675, 5);
    expect(store.ratings[0]!.resultId).toBe(F);
  });
});
