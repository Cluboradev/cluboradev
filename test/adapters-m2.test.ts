import { describe, expect, test } from "bun:test";
import { EspnTennisAdapter, TennisDataAdapter } from "../src/ingest/ten/index.ts";
import { TheSportsDbAdapter } from "../src/ingest/common/thesportsdb.ts";
import { EspnAdapter, espnUsStatus } from "../src/ingest/common/espn.ts";
import { NflverseAdapter, BalldontlieAdapter, nflSources, nbaSources, NFL_SOURCES, NBA_SOURCES } from "../src/ingest/us/index.ts";
import { tennisSources, TEN_SOURCES } from "../src/ingest/ten/index.ts";
import { cricketSources, CRI_SOURCES, statusFromResultText, cricsheetReport } from "../src/ingest/cri/index.ts";
import { FixtureMatcher, flipStatus } from "../src/ingest/matcher.ts";
import { buildDirectory } from "../src/registry/directory.ts";
import type { Fixture } from "../src/domain/types.ts";

const load = (f: string) => Bun.file(new URL(`./fixtures/m2/${f}`, import.meta.url)).json();

describe("three sources per sport (B§3)", () => {
  test("NFL, NBA, tennis, cricket", () => {
    expect(nflSources().map((s) => s.source)).toEqual([...NFL_SOURCES]);
    expect(nbaSources().map((s) => s.source)).toEqual([...NBA_SOURCES]);
    expect(tennisSources().map((s) => s.source)).toEqual([...TEN_SOURCES]);
    expect(cricketSources().map((s) => s.source)).toEqual([...CRI_SOURCES]);
  });
});

describe("tennis adapters", () => {
  test("ESPN: finals, retirements (side that advanced, completed sets), walkovers", async () => {
    const r = new EspnTennisAdapter().parse(await load("espn_ten_wimbledon.json"));
    const piros = r.find((x) => x.awayName.endsWith("Zsombor Piros") || x.homeName.endsWith("Zsombor Piros"))!;
    expect(piros.status).toBe("final");
    const sweeny = r.find((x) => x.homeName.includes("Darwin Blanch") || x.awayName.includes("Darwin Blanch"))!;
    // Blanch 6-2 6-7 0-4 ret.: one set each completed; Sweeny advanced
    expect([sweeny.homeScore, sweeny.awayScore].sort()).toEqual([1, 1]);
    expect(sweeny.status).toBe(sweeny.homeName.includes("Sweeny") ? "retired_home" : "retired_away");
    expect(r.every((x) => x.homeName.startsWith("atp|") || x.homeName.startsWith("wta|"))).toBe(true);
    expect(r.some((x) => x.homeName.startsWith("wta|"))).toBe(true);
  });

  test("tennis-data rows", () => {
    const r = new TennisDataAdapter().parse([{ date: "2026-07-01", surface: "Grass", winner: "Sinner J.", loser: "Alcaraz C.", wsets: "3", lsets: "1", comment: "Completed" }, { date: "2026-07-01", surface: "Grass", winner: "A B.", loser: "C D.", wsets: "", lsets: "", comment: "Walkover" }], "atp");
    expect(r[0]).toMatchObject({ comp: "atp-grass", homeName: "atp|Sinner J.", homeScore: 3, awayScore: 1, status: "final" });
    expect(r[1]).toMatchObject({ status: "walkover", homeScore: null });
  });
});

describe("US sports adapters", () => {
  test("TheSportsDB NFL/NBA recorded payloads", async () => {
    const n = new TheSportsDbAdapter("nfl", {}).parse(await load("tsdb_nfl.json"), "nfl");
    expect(n[0]).toMatchObject({ homeName: "Seattle Seahawks", awayName: "Dallas Cowboys", homeScore: 36, awayScore: 10, status: "final" });
    const b = new TheSportsDbAdapter("nba", {}).parse(await load("tsdb_nba.json"), "nba");
    expect(b[0]).toMatchObject({ homeName: "New Orleans Pelicans", homeScore: 119, awayScore: 120 });
  });
  test("ESPN: overtime via period", () => {
    const ev = (period: number) => ({ events: [{ id: "1", date: "2026-11-01T18:00Z", competitions: [{ status: { type: { name: "STATUS_FINAL" }, period }, competitors: [{ homeAway: "home", team: { id: "1", displayName: "Kansas City Chiefs" }, score: "27" }, { homeAway: "away", team: { id: "2", displayName: "Buffalo Bills" }, score: "24" }] }] }] });
    const a = new EspnAdapter("nfl", {}, espnUsStatus);
    expect(a.parse(ev(5), "reg")[0]!.status).toBe("final_aet");
    expect(a.parse(ev(4), "reg")[0]!.status).toBe("final");
  });
  test("nflverse rows (scores filled only after the game)", () => {
    const r = new NflverseAdapter().parse("game_id,season,game_type,week,gameday,gametime,away_team,away_score,home_team,home_score,overtime\n2026_14_DAL_SEA,2026,REG,14,2026-12-07,20:15,DAL,10,SEA,36,0\n2026_18_DAL_WAS,2026,REG,18,2027-01-10,13:00,DAL,,WAS,,\n");
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ homeName: "Seattle Seahawks", awayName: "Dallas Cowboys", homeScore: 36, awayScore: 10, status: "final" });
  });
  test("balldontlie: finals only, OT by period; needs a key from .env", async () => {
    const g = (status: string, period: number) => ({ id: 1, date: "2026-12-07", status, period, postseason: false, home_team: { abbreviation: "LAL", full_name: "Los Angeles Lakers" }, visitor_team: { abbreviation: "BOS", full_name: "Boston Celtics" }, home_team_score: 110, visitor_team_score: 108 });
    const r = new BalldontlieAdapter("k").parse({ data: [g("Final", 5), g("3rd Qtr", 3)] });
    expect(r).toHaveLength(1);
    expect(r[0]!.status).toBe("final_aet");
    await expect(new BalldontlieAdapter("").fetchDay("2026-12-07")).rejects.toThrow(/BALLDONTLIE_API_KEY/);
  });
});

describe("cricket adapters", () => {
  test("official result text", () => {
    expect(statusFromResultText("India won by 5 wickets", "Australia", "India")).toBe("final_away_wkts:5");
    expect(statusFromResultText("Mumbai Indians won by 12 runs", "Mumbai Indians", "Chennai Super Kings")).toBe("final_home_runs:12");
    expect(statusFromResultText("England won by an innings and 68 runs", "England", "India")).toBe("final_home_runs:68");
    expect(statusFromResultText("Match tied (Delhi Capitals won the Super Over)", "Delhi Capitals", "Rajasthan Royals")).toBe("final_so_home");
    expect(statusFromResultText("Match tied", "A", "B")).toBe("final_tie");
    expect(statusFromResultText("No result", "A", "B")).toBe("no_result");
    expect(statusFromResultText("Match drawn", "A", "B")).toBe("final_draw");
  });
  test("Cricsheet JSON: outcome only, totals summed, super-over innings excluded", () => {
    const j = { info: { gender: "male", teams: ["Delhi Capitals", "Rajasthan Royals"], dates: ["2026-04-10"], match_type: "T20", event: { name: "Indian Premier League" }, outcome: { result: "tie", eliminator: "Rajasthan Royals" } }, innings: [{ team: "Delhi Capitals", overs: [{ deliveries: [{ runs: { total: 6 } }, { runs: { total: 4 } }] }] }, { team: "Rajasthan Royals", overs: [{ deliveries: [{ runs: { total: 10 } }] }] }, { team: "Rajasthan Royals", super_over: true, overs: [{ deliveries: [{ runs: { total: 15 } }] }] }] };
    expect(cricsheetReport(j)).toMatchObject({ comp: "ipl", homeScore: 10, awayScore: 10, status: "final_so_away" });
  });
});

describe("matching (all sports)", () => {
  const dir = buildDirectory({ fdNames: [], shadow: new Map() }, ["atp-sinner-j", "wta-wang-x", "atp-auger-aliassime-f"]);
  test("names resolve per sport", () => {
    expect(dir.resolve("nfl", "Las Vegas Raiders")).toBe("nfl:raiders");
    expect(dir.resolve("nfl", "Oakland Raiders")).toBe("nfl:raiders");
    expect(dir.resolve("nba", "LA Clippers")).toBe("nba:clippers");
    expect(dir.resolve("cri", "Royal Challengers Bangalore")).toBe("cri:royal-challengers-bengaluru");
    expect(dir.resolve("ten", "atp|Jannik Sinner")).toBe("ten:atp-sinner-j");
    expect(dir.resolve("ten", "wta|Wang Xiyu")).toBe("ten:wta-wang-x");
    expect(dir.resolve("ten", "atp|Felix Auger-Aliassime")).toBe("ten:atp-auger-aliassime-f");
    expect(dir.resolve("ten", "atp|Sinner J.")).toBe("ten:atp-sinner-j");
  });
  test("cricket / tennis reports in the other order are flipped onto the fixture", () => {
    const cal: Fixture[] = [{ id: "cri:ipl:2026-04-10:delhi-capitals:rajasthan-royals", sport: "cri", home: "cri:delhi-capitals", away: "cri:rajasthan-royals", startTs: new Date("2026-04-10T14:00:00Z"), status: "live" }];
    const m = new FixtureMatcher(dir, () => cal);
    const o = m.toObservation({ source: "espn", sport: "cri", comp: "ipl", homeName: "Rajasthan Royals", awayName: "Delhi Capitals", kickoff: new Date("2026-04-10T14:00:00Z"), homeScore: 180, awayScore: 170, status: "final_home_runs:10" }, new Date());
    expect(o).toMatchObject({ homeScore: 170, awayScore: 180, status: "final_away_runs:10" });
    expect(flipStatus("retired_home")).toBe("retired_away");
  });
  test("football / US fixtures are never flipped (a reversed pairing is another match)", () => {
    const cal: Fixture[] = [{ id: "nfl:reg:2026-12-07:seahawks:cowboys", sport: "nfl", home: "nfl:seahawks", away: "nfl:cowboys", startTs: new Date("2026-12-08T01:15:00Z"), status: "live" }];
    const m = new FixtureMatcher(dir, () => cal);
    expect(m.toObservation({ source: "x", sport: "nfl", comp: "reg", homeName: "Dallas Cowboys", awayName: "Seattle Seahawks", kickoff: new Date("2026-12-08T01:15:00Z"), homeScore: 10, awayScore: 36, status: "final" }, new Date())).toBeUndefined();
  });
});

describe("live-verified cricket and tennis sources (N-037, N-080)", () => {
  test("ESPN cricket header: international ODI with official margin", async () => {
    const { EspnCricketAdapter } = await import("../src/ingest/cri/index.ts");
    const r = new EspnCricketAdapter().parse(await load("espn_cricket_header_20261207.json"));
    expect(r).toEqual([expect.objectContaining({ comp: "intl-odi", homeName: "South Africa", awayName: "Bangladesh", homeScore: 274, awayScore: 271, status: "final_home_wkts:3" })]);
  });
  test("ESPN result text with abbreviations; Test totals over innings", async () => {
    const { statusFromResultText, EspnCricketAdapter } = await import("../src/ingest/cri/index.ts");
    expect(statusFromResultText("RCB won by 7 wkts (22b rem)", "Kolkata Knight Riders", "Royal Challengers Bengaluru", "KKR", "RCB")).toBe("final_away_wkts:7");
    expect(statusFromResultText("RR won by 6 runs", "Rajasthan Royals", "Chennai Super Kings", "RR", "CSK")).toBe("final_home_runs:6");
    const ev = { sports: [{ leagues: [{ name: "India tour of England", events: [{ id: "1", date: "2026-07-01T10:00:00Z", eventType: "TEST", fullStatus: { longSummary: "England won by 5 wickets", type: { state: "post" } }, competitors: [{ homeAway: "home", displayName: "England", abbreviation: "ENG", score: "300 & 210/5" }, { homeAway: "away", displayName: "India", abbreviation: "IND", score: "320 & 189" }] }] }] }] };
    expect(new EspnCricketAdapter().parse(ev)[0]).toMatchObject({ comp: "intl-test", homeScore: 510, awayScore: 509, status: "final_home_wkts:5" });
  });
  test("CricketData.org match list (shape per its documentation)", async () => {
    const { CricketDataAdapter } = await import("../src/ingest/cri/index.ts");
    const r = new CricketDataAdapter("k").parse({ data: [{ id: "x", name: "South Africa vs Bangladesh, 3rd ODI", matchType: "odi", status: "South Africa won by 3 wkts", date: "2026-12-07", dateTimeGMT: "2026-12-07T11:30:00", teams: ["South Africa", "Bangladesh"], score: [{ r: 271, w: 9, o: 50, inning: "Bangladesh Inning 1" }, { r: 274, w: 7, o: 48, inning: "South Africa Inning 1" }], matchEnded: true }] });
    expect(r[0]).toMatchObject({ homeScore: 274, awayScore: 271, status: "final_home_wkts:3", comp: "intl-odi" });
    await expect(new CricketDataAdapter("").fetchDay("2026-12-07")).rejects.toThrow(/CRICKETDATA_API_KEY/);
  });
  test("TheSportsDB tennis result text and surname-only names", async () => {
    const { parseTsdbTennisResult, TsdbTennisAdapter } = await import("../src/ingest/ten/index.ts");
    expect(parseTsdbTennisResult("Shelton  beat Fils  2-1\nShelton : 6 3 6\nFils : 2 6 3")).toEqual({ winner: "Shelton", loser: "Fils", ws: 2, ls: 1, retired: false });
    const r = new TsdbTennisAdapter("k").parse({ events: [{ idEvent: "1", dateEvent: "2026-11-15", strResult: "Shelton  beat Fils  2-1\nShelton : 6 3 6" }] }, "atp");
    expect(r[0]).toMatchObject({ homeName: "atp|Shelton", awayName: "atp|Fils", homeScore: 2, awayScore: 1, status: "final" });
    const d = buildDirectory({ fdNames: [], shadow: new Map() }, ["atp-shelton-b", "atp-zverev-a", "atp-zverev-m"]);
    expect(d.resolve("ten", "atp|Shelton")).toBe("ten:atp-shelton-b");
    expect(d.resolve("ten", "atp|Zverev")).toBeUndefined(); // ambiguous surname: the matcher's one-side fallback places it
  });
});

describe("CricketData.org live feed (N-081)", () => {
  test("innings with both teams in the label go to the other side", async () => {
    const { inningsTotals } = await import("../src/ingest/cri/index.ts");
    // real labels from currentMatches, 2026-12-07
    expect(inningsTotals(["South Africa", "Bangladesh"], [{ r: 271, inning: "bangladesh Inning 1" }, { r: 274, inning: "South Africa,Bangladesh Inning 1" }])).toEqual([274, 271]);
    expect(inningsTotals(["Kuwait", "Jersey"], [{ r: 120, inning: "kuwait Inning 1" }, { r: 121, inning: "Kuwait,Jersey Inning 1" }])).toEqual([120, 121]);
    expect(inningsTotals(["England", "India"], [{ r: 300, inning: "England Inning 1" }, { r: 320, inning: "India Inning 1" }, { r: 210, inning: "England Inning 2" }, { r: 189, inning: "England,India Inning 2" }])).toEqual([510, 509]);
  });
  test("daily call budget is enforced", async () => {
    const { CricketDataAdapter } = await import("../src/ingest/cri/index.ts");
    let calls = 0;
    const fetcher = (async () => { calls++; return new Response(JSON.stringify({ data: [] })); }) as unknown as typeof fetch;
    const a = new CricketDataAdapter("k", 2, 2);
    await a.fetchDay("2026-12-07", fetcher); // one page (fewer than 25 rows)
    await a.fetchDay("2026-12-07", fetcher);
    await expect(a.fetchDay("2026-12-07", fetcher)).rejects.toThrow(/budget/);
    expect(calls).toBe(2);
  });
  test("throttle: at most once per interval, only when needed", async () => {
    const { throttled } = await import("../src/ingest/throttle.ts");
    let n = 0;
    let need = false;
    const inner = { source: "x", sport: "cri" as const, parse: () => [], fetchDay: async () => { n++; return []; } };
    const t = throttled(inner, { minIntervalMs: 60_000, when: async () => need });
    await t.fetchDay("2026-12-07");
    expect(n).toBe(0);
    need = true;
    await t.fetchDay("2026-12-07");
    await t.fetchDay("2026-12-07");
    expect(n).toBe(1);
  });
});
