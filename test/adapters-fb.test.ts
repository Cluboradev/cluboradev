import { describe, expect, test } from "bun:test";
import { EspnAdapter } from "../src/ingest/common/espn.ts";
import { TheSportsDbAdapter } from "../src/ingest/common/thesportsdb.ts";
import { FootballDataOrgAdapter } from "../src/ingest/fb/football-data-org.ts";
import { FB_ESPN_LEAGUES, FB_TSDB_LEAGUES, FB_SOURCES, footballSources } from "../src/ingest/fb/index.ts";
import { FixtureMatcher } from "../src/ingest/matcher.ts";
import { Directory } from "../src/registry/directory.ts";
import { loadFootballHistory } from "../src/history/football.ts";
import type { Fixture } from "../src/domain/types.ts";

const load = (f: string) => Bun.file(new URL(`./fixtures/fb/${f}`, import.meta.url)).json();

describe("results-ingest-fb adapters (recorded public payloads)", () => {
  test("three independent sources configured (B§3)", () => {
    const s = footballSources();
    expect(s.map((x) => x.source)).toEqual([...FB_SOURCES]);
    expect(new Set(s.map((x) => x.source)).size).toBeGreaterThanOrEqual(3);
  });

  test("ESPN: shoot-out leg is reported with its own score and the shoot-out winner", async () => {
    const r = new EspnAdapter("fb", FB_ESPN_LEAGUES).parse(await load("espn_ucl_20250311.json"), "UCL");
    const liv = r.find((x) => x.homeName === "Liverpool")!;
    expect(liv).toMatchObject({ awayName: "Paris Saint-Germain", homeScore: 0, awayScore: 1, status: "final_pens_away", source: "espn" });
    expect(liv.kickoff.toISOString()).toBe("2025-03-11T20:00:00.000Z");
  });

  test("ESPN: league full-time results", async () => {
    const r = new EspnAdapter("fb", FB_ESPN_LEAGUES).parse(await load("espn_epl_20251206.json"), "EPL");
    expect(r.length).toBe(7);
    expect(r[0]).toMatchObject({ homeName: "Aston Villa", awayName: "Arsenal", homeScore: 2, awayScore: 1, status: "final" });
  });

  test("ESPN: in-progress matches are not reported", () => {
    const p = { events: [{ id: "1", date: "2026-01-01T15:00Z", competitions: [{ status: { type: { name: "STATUS_IN_PROGRESS" } }, competitors: [{ homeAway: "home", team: { id: "1", displayName: "A" }, score: "1" }, { homeAway: "away", team: { id: "2", displayName: "B" }, score: "0" }] }] }] };
    expect(new EspnAdapter("fb", FB_ESPN_LEAGUES).parse(p, "EPL")).toEqual([]);
  });

  test("TheSportsDB: full time", async () => {
    const r = new TheSportsDbAdapter("fb", FB_TSDB_LEAGUES).parse(await load("tsdb_epl_past.json"), "EPL");
    expect(r[0]).toMatchObject({ homeName: "Tottenham Hotspur", awayName: "Arsenal", homeScore: 1, awayScore: 1, status: "final" });
  });

  test("TheSportsDB: penalties without a shoot-out score give no report; postponed has no score", () => {
    const a = new TheSportsDbAdapter("fb", FB_TSDB_LEAGUES);
    const base = { idEvent: "1", dateEvent: "2026-01-01", strTime: "20:00:00", strHomeTeam: "A", strAwayTeam: "B", intHomeScore: "1", intAwayScore: "1" };
    expect(a.parse({ events: [{ ...base, strStatus: "PEN" }] }, "UCL")).toEqual([]);
    expect(a.parse({ events: [{ ...base, strStatus: "PEN", intHomeScoreExtra: "5", intAwayScoreExtra: "4" }] }, "UCL")[0]!.status).toBe("final_pens_home");
    expect(a.parse({ events: [{ ...base, strStatus: "NS", strPostponed: "yes" }] }, "UCL")[0]).toMatchObject({ status: "postponed", homeScore: null });
  });

  test("football-data.org: regular, extra time, shoot-out, awarded", () => {
    const m = (status: string, score: object, id = 1) => ({ id, utcDate: "2026-03-11T20:00:00Z", status, competition: { code: "CL" }, homeTeam: { name: "Liverpool FC" }, awayTeam: { name: "Paris Saint-Germain FC" }, score });
    const r = new FootballDataOrgAdapter("x").parse({
      matches: [
        m("FINISHED", { duration: "REGULAR", fullTime: { home: 2, away: 0 } }),
        m("FINISHED", { duration: "EXTRA_TIME", fullTime: { home: 3, away: 2 } }),
        m("FINISHED", { duration: "PENALTY_SHOOTOUT", fullTime: { home: 2, away: 5 }, regularTime: { home: 1, away: 1 }, extraTime: { home: 0, away: 0 }, penalties: { home: 1, away: 4 } }),
        m("AWARDED", { duration: "REGULAR", fullTime: { home: 0, away: 3 } }),
        m("IN_PLAY", { duration: "REGULAR", fullTime: { home: 0, away: 0 } }),
      ],
    });
    expect(r.map((x) => [x.homeScore, x.awayScore, x.status, x.comp])).toEqual([
      [2, 0, "final", "UCL"],
      [3, 2, "final_aet", "UCL"],
      [1, 1, "final_pens_away", "UCL"],
      [0, 3, "awarded", "UCL"],
    ]);
  });

  test("football-data.org refuses to run without a token from .env", async () => {
    await expect(new FootballDataOrgAdapter("").fetchDay("2026-01-01")).rejects.toThrow(/TOKEN/);
  });
});

describe("matching reports to calendar fixtures", () => {
  const h = loadFootballHistory();
  const dir = new Directory(h.fdNames, h.shadow);
  test("every source spelling of the 96 clubs resolves", () => {
    for (const n of ["AFC Bournemouth", "Brighton & Hove Albion", "Nottingham Forest", "Manchester United", "Paris Saint-Germain", "Bayern Munich", "FC Bayern München", "Borussia Mönchengladbach", "Inter Milan", "Atlético Madrid", "Real Betis", "1. FC Köln", "VfB Stuttgart", "Olympique Lyonnais"]) {
      expect(dir.resolve("fb", n)).toBeDefined();
    }
    expect(dir.resolve("fb", "Tottenham Hotspur")).toBe("fb:tottenham");
  });

  test("one-side fallback for an unfamiliar opponent spelling", () => {
    const cal: Fixture[] = [{ id: "fb:UCL:2025-03-11:barcelona:x-benfica-por", sport: "fb", home: "fb:barcelona", away: "fb:x-benfica-por", startTs: new Date("2025-03-11T17:45:00Z"), status: "live" }];
    const m = new FixtureMatcher(dir, () => cal);
    const o = m.toObservation({ source: "espn", sport: "fb", comp: "UCL", homeName: "Barcelona", awayName: "Benfica", kickoff: new Date("2025-03-11T17:45:00Z"), homeScore: 3, awayScore: 1, status: "final" }, new Date());
    expect(o?.fixtureId).toBe(cal[0]!.id);
  });
});
