import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { EspnAdapter, espnUsStatus } from "../src/ingest/common/espn.ts";
import { EspnTennisAdapter } from "../src/ingest/ten/index.ts";
import { EspnCricketAdapter } from "../src/ingest/cri/index.ts";
import { FB_ESPN_LEAGUES } from "../src/ingest/fb/index.ts";
import { toFixtures, fixtureDate, calendarDates, loadCalendar, type CalendarDirectory } from "../src/services/calendar.ts";
import { espnStarted } from "../src/ingest/types.ts";
import type { ScheduleEntry, ScheduleSource } from "../src/ingest/types.ts";
import { buildDirectory } from "../src/registry/directory.ts";
import { loadFootballHistory } from "../src/history/football.ts";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { clubs, fixtures } from "../src/db/schema.ts";
import { FixtureMatcher } from "../src/ingest/matcher.ts";
import { calendarWindow } from "../src/services/match-state.ts";
import { ingestReports, type IngestStats } from "../src/services/ingest.ts";
import { ResultsPipeline } from "../src/pipeline/pipeline.ts";
import { DbStore } from "../src/pipeline/db-store.ts";
import { MemoryHolds, MemoryPager } from "../src/pipeline/holds.ts";
import { RatingBook } from "../src/elo/engine.ts";
import { footballRule } from "../src/elo/rules/football.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { ApiData } from "../src/api/data.ts";

/** N-088: the fixtures calendar (B§1). Recorded-shape payloads; the database part needs Postgres. */
const ev = (id: string, date: string, home: string, away: string, status = "STATUS_SCHEDULED", seasonType?: number) => ({
  id,
  date,
  ...(seasonType ? { season: { type: seasonType } } : {}),
  competitions: [{ status: { type: { name: status } }, competitors: [{ homeAway: "home", team: { id: "1", displayName: home } }, { homeAway: "away", team: { id: "2", displayName: away } }] }],
});

describe("schedule parsers keep every status and carry the competition", () => {
  test("football: league, Champions League and cup codes; scheduled and finished events alike", () => {
    const a = new EspnAdapter("fb", FB_ESPN_LEAGUES);
    const p = { events: [ev("1", "2026-12-13T15:00Z", "Arsenal", "Chelsea"), ev("2", "2026-12-09T20:00Z", "Arsenal", "Real Madrid", "STATUS_FULL_TIME")] };
    expect(a.schedule(p, "UCL").map((e) => [e.comp, e.homeName])).toEqual([["UCL", "Arsenal"], ["UCL", "Arsenal"]]);
    expect(a.schedule(p, "CUP-FA")[0]!.comp).toBe("CUP-FA");
    expect(a.parse(p, "UCL")).toHaveLength(1); // the results parser still takes finals only
  });
  test("NFL/NBA: reg or post from the ESPN season type", () => {
    const a = new EspnAdapter("nfl", { nfl: "football/nfl" }, espnUsStatus);
    expect(a.schedule({ events: [ev("1", "2027-01-10T18:00Z", "Buffalo Bills", "New England Patriots", "STATUS_SCHEDULED", 3)] }, "nfl")[0]!.comp).toBe("post");
    expect(a.schedule({ events: [ev("1", "2026-12-14T18:00Z", "Buffalo Bills", "New England Patriots", "STATUS_SCHEDULED", 2)] }, "nfl")[0]!.comp).toBe("reg");
  });
  test("tennis: tour and surface; cricket: the ladder comp", () => {
    const ten = new EspnTennisAdapter().schedule({
      events: [{ surface: "Clay", groupings: [{ grouping: { displayName: "Men's Singles" }, competitions: [{ id: "9", date: "2026-12-12T10:00Z", status: { type: { name: "STATUS_SCHEDULED" } }, competitors: [{ order: 1, athlete: { displayName: "Jannik Sinner" } }, { order: 2, athlete: { displayName: "Carlos Alcaraz" } }] }] }] }],
    });
    expect(ten[0]).toMatchObject({ comp: "atp-clay", homeName: "atp|Jannik Sinner", awayName: "atp|Carlos Alcaraz" });
    const cri = new EspnCricketAdapter().schedule({ sports: [{ leagues: [{ name: "India tour of Australia", events: [
      { id: 5, date: "2026-12-12T03:00Z", eventType: "ODI", class: { generalClassCard: "ODI" }, competitors: [{ homeAway: "home", displayName: "Australia" }, { homeAway: "away", displayName: "India" }] },
      { id: 6, date: "2026-12-12T08:00Z", eventType: "Test", class: { generalClassCard: "Other match" }, competitors: [{ homeAway: "home", displayName: "Cricket South Africa Invitation XI" }, { homeAway: "away", displayName: "England" }] },
      { id: 7, date: "2026-12-12T08:00Z", eventType: "T20", class: { generalClassCard: "Women T20" }, competitors: [{ homeAway: "home", displayName: "New Zealand Women" }, { homeAway: "away", displayName: "Bangladesh Women" }] },
    ] }, { name: "Indian Premier League 2027", events: [{ id: 8, date: "2027-04-02T14:00Z", class: { generalClassCard: "Twenty20" }, competitors: [{ homeAway: "home", displayName: "Mumbai Indians" }, { homeAway: "away", displayName: "Chennai Super Kings" }] }] }] }] });
    expect(cri.map((x) => [x.comp, x.homeName])).toEqual([["intl-odi", "Australia"], ["ipl", "Mumbai Indians"]]); // warm-up and women's matches are not on the ladder
  });
});

describe("calendar entries → fixture ids", () => {
  const dir = buildDirectory(loadFootballHistory());
  const known = (id: string) => ["fb:arsenal", "fb:chelsea", "fb:real-madrid", "nba:lakers", "nba:celtics"].includes(id) || id.startsWith("nba:");
  const e = (x: Partial<ScheduleEntry>): ScheduleEntry => ({ sport: "fb", comp: "EPL", homeName: "Arsenal", awayName: "Chelsea", kickoff: new Date("2026-12-13T15:00Z"), sourceEventId: "1", ...x });

  test("football ids carry the competition the K value needs", () => {
    const { out } = toFixtures([e({}), e({ comp: "UCL", awayName: "Real Madrid", sourceEventId: "2" }), e({ comp: "CUP-FA", sourceEventId: "3" })], dir as CalendarDirectory, known);
    expect(out.map((x) => x.fixture.id)).toEqual(["fb:EPL:2026-12-13:arsenal:chelsea", "fb:UCL:2026-12-13:arsenal:real-madrid", "fb:CUP-FA:2026-12-13:arsenal:chelsea"]);
  });

  test("an unknown opponent of a known club becomes an inactive club; two unknown sides are skipped", () => {
    const { out, skipped } = toFixtures([e({ comp: "UCL", awayName: "Some New Club FC", sourceEventId: "4" }), e({ homeName: "Nobody United", awayName: "Nowhere Town", sourceEventId: "5" })], dir as CalendarDirectory, known);
    expect(out).toHaveLength(1);
    expect(out[0]!.fixture.away).toBe("fb:some-new-club-fc");
    expect(out[0]!.newClubs).toEqual([{ id: "fb:some-new-club-fc", sport: "fb", name: "Some New Club FC" }]);
    expect(skipped).toBe(1);
    expect(dir.resolve("fb", "Some New Club FC")).toBe("fb:some-new-club-fc"); // known to the matcher from now on
  });

  test("matcher: a second shadow id for the opponent still matches the club's only fixture", () => {
    const f = { id: "fb:UCL:2026-12-09:x-psv-eindhoven-ned:ath-madrid", sport: "fb" as const, home: "fb:x-psv-eindhoven-ned", away: "fb:ath-madrid", startTs: new Date("2026-12-09T20:00Z"), status: "scheduled" as const };
    const m = new FixtureMatcher(dir, () => [f]);
    const r = { source: "football-data.org", sport: "fb" as const, comp: "UCL", homeName: "PSV", awayName: "Club Atlético de Madrid", kickoff: new Date("2026-12-09T20:00Z"), homeScore: 1, awayScore: 1, status: "final" as const };
    expect(dir.resolve("fb", "PSV")).not.toBe(f.home); // the other shadow id
    expect(m.match(r)?.id).toBe(f.id);
    // two fixtures for the club in the window: no guess
    const m2 = new FixtureMatcher(dir, () => [f, { ...f, id: "fb:UCL:2026-12-10:x-psv-eindhoven-ned:arsenal", away: "fb:arsenal", startTs: new Date("2026-12-10T20:00Z") }]);
    expect(m2.match({ ...r, homeName: "Juventus Test", awayName: "Club Atlético de Madrid" })?.id).toBe(f.id);
    expect(m2.match({ ...r, awayName: "Unknown Side" })).toBeUndefined();
  });

  test("source spellings of opponents meet the seeded shadow id with the history (ids unchanged)", async () => {
    const { lookupKey, looseKey } = await import("../src/registry/names.ts");
    const { shadowSlug } = await import("../src/history/football.ts");
    expect(lookupKey("Bodo/Glimt")).toBe(lookupKey("FK Bodø/Glimt"));
    expect(lookupKey("Slovan Bratislava")).toBe(lookupKey("ŠK Slovan Bratislava"));
    expect(looseKey("FK Bodø/Glimt")).toBe("fk bod glimt"); // slugs keep the old key
    expect(shadowSlug("FK Bodø/Glimt", "NOR")).toBe("x-fk-bod-glimt-nor");
    expect(dir.resolve("fb", "Bodo/Glimt")).toBe("fb:x-fk-bod-glimt-nor");
    expect(dir.resolve("fb", "Slovan Bratislava")).toBe("fb:x-sk-slovan-bratislava-svk");
    expect(dir.resolve("fb", "FK Shakhtar Donetsk")).toBe("fb:x-shakhtar-donetsk-ukr"); // the id with more history
  });

  test("NFL/NBA use the US Eastern date, as the seeded history does; the rest UTC", () => {
    const late = new Date("2026-12-11T00:30:00Z"); // 19:30 in New York on the 10th
    expect(fixtureDate("nba", late)).toBe("2026-12-10");
    expect(fixtureDate("fb", late)).toBe("2026-12-11");
    expect(calendarDates(new Date("2026-12-10T12:00Z"))).toEqual(["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"]);
  });
});

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try {
  const s = postgres(url, { max: 1, connect_timeout: 3 });
  await s`select 1`;
  await s.end();
} catch {
  reachable = false;
}

describe("N-112: ESPN status → started", () => {
  test("in progress or over counts; scheduled, postponed and cancelled do not", () => {
    expect(espnStarted({ state: "in", name: "STATUS_IN_PROGRESS" })).toBe(true);
    expect(espnStarted({ state: "post", name: "STATUS_FINAL", completed: true })).toBe(true);
    expect(espnStarted({ state: "post", name: "STATUS_RETIRED" })).toBe(true);
    expect(espnStarted({ state: "pre", name: "STATUS_SCHEDULED" })).toBe(false);
    expect(espnStarted({ state: "post", name: "STATUS_POSTPONED" })).toBe(false);
    expect(espnStarted({ state: "post", name: "STATUS_CANCELED" })).toBe(false);
    expect(espnStarted(undefined)).toBe(false);
  });
  test("the tennis schedule carries it", () => {
    const comp = (id: string, state: string, name: string) => ({ id, date: "2026-12-11T13:10Z", status: { type: { state, name } }, competitors: [{ homeAway: "home", order: 1, athlete: { displayName: "A One" } }, { homeAway: "away", order: 2, athlete: { displayName: "B Two" } }] });
    const e = new EspnTennisAdapter().schedule({ events: [{ surface: "hard", groupings: [{ grouping: { displayName: "Men's Singles" }, competitions: [comp("1", "in", "STATUS_IN_PROGRESS"), comp("2", "pre", "STATUS_SCHEDULED")] }] }] });
    expect(e.map((x) => [x.sourceEventId, x.started])).toEqual([["1", true], ["2", false]]);
  });
});

describe.skipIf(!reachable)("calendar on the B§9 tables: a live report now matches and is rated", () => {
  test("load → match → 2-of-3 quorum → confirm window → rating and Form Price", async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const { sql, db } = connect(url);
    try {
      await db.insert(clubs).values([
        { id: "fb:arsenal", sport: "fb", name: "Arsenal", ticker: "ARS", league: "EPL", tier: 1, active: true },
        { id: "fb:chelsea", sport: "fb", name: "Chelsea", ticker: "CHE", league: "EPL", tier: 1, active: true },
      ]);
      // an already-seeded fixture of the same match under another id (history dated a day apart) is not added twice
      await db.insert(fixtures).values({ id: "fb:EPL:2026-12-05:chelsea:arsenal", sport: "fb", home: "fb:chelsea", away: "fb:arsenal", startTs: new Date("2026-12-06T17:30Z"), status: "final" });
      const dir = buildDirectory(loadFootballHistory());
      const src: ScheduleSource = {
        source: "espn",
        sport: "fb",
        fetchSchedule: async (date) =>
          date === "2026-12-13"
            ? [{ sport: "fb", comp: "EPL", homeName: "Arsenal", awayName: "Chelsea", kickoff: new Date("2026-12-13T15:00Z"), sourceEventId: "a" }, { sport: "fb", comp: "UCL", homeName: "Arsenal", awayName: "Slavia Prague Test", kickoff: new Date("2026-12-13T20:00Z"), sourceEventId: "b" }]
            : date === "2026-12-06"
              ? [{ sport: "fb", comp: "EPL", homeName: "Chelsea", awayName: "Arsenal", kickoff: new Date("2026-12-06T17:30Z"), sourceEventId: "c" }]
              : [],
      };
      const fail: ScheduleSource = { source: "espn", sport: "nba", fetchSchedule: async () => Promise.reject(new Error("timed out")) };
      const st = await loadCalendar(db, dir, ["2026-12-06", "2026-12-13"], { fb: [src], nba: [fail], nfl: [], ten: [], cri: [] } as never);
      expect(st).toMatchObject({ entries: 3, upserted: 2, existing: 1, newClubs: 1 });
      expect(st.errors).toHaveLength(2); // the failing source, one per date; the rest loaded
      const F = "fb:EPL:2026-12-13:arsenal:chelsea";
      expect((await sql`select status from fixtures where id = ${F}`)[0]!.status).toBe("scheduled");
      expect((await sql`select active from clubs where id = 'fb:slavia-prague-test'`)[0]!.active).toBe(false);
      // a second pass changes nothing
      expect(await loadCalendar(db, dir, ["2026-12-06", "2026-12-13"], { fb: [src], nba: [], nfl: [], ten: [], cri: [] } as never)).toMatchObject({ upserted: 2, newClubs: 0 });
      expect((await sql`select count(*)::int as n from fixtures`)[0]!.n).toBe(3);

      // the live result: reports from the three sources now match the calendar fixture
      const at = new Date("2026-12-13T17:00Z");
      const cal = await calendarWindow(db, at);
      const matcher = new FixtureMatcher(dir, () => cal);
      const pipeline = new ResultsPipeline({ store: new DbStore(db), book: new RatingBook({ fb: footballRule }), holds: new MemoryHolds(), pager: new MemoryPager(), sources: { fb: ["espn", "football-data.org", "thesportsdb"] } as never, scales: new ScaleSchedule(() => []) });
      const stats: IngestStats = { reports: 0, observed: 0, unchanged: 0, unmatched: [], errors: [] };
      const rep = (source: string, name = "Arsenal") => ({ source, sport: "fb" as const, comp: "EPL", homeName: name, awayName: "Chelsea", kickoff: new Date("2026-12-13T15:00Z"), homeScore: 2, awayScore: 1, status: "final" as const });
      await ingestReports([rep("espn"), rep("football-data.org", "Arsenal FC"), rep("thesportsdb")], { matcher, pipeline, kv: new MemoryKV(), now: () => at }, stats);
      expect(stats).toMatchObject({ reports: 3, observed: 3, unmatched: [] });
      expect((await sql`select count(*)::int as n from result_obs where fixture_id = ${F}`)[0]!.n).toBe(3);
      const r = (await sql`select quorum_at, applied_at, home_score, away_score from results where fixture_id = ${F}`)[0]!;
      expect([r.home_score, r.away_score, r.applied_at]).toEqual([2, 1, null]); // quorum, waiting in the confirm window
      expect(await pipeline.tick(new Date(at.getTime() + 9 * 60_000))).toBe(0); // 9 minutes: still waiting
      expect(await pipeline.tick(new Date(at.getTime() + 10 * 60_000))).toBe(1); // 10 minutes: applied
      const rows = await sql`select club_id, rating::float as rating, form_price::float as fp from ratings where result_id = ${F} order by club_id`;
      expect(rows.map((x) => x.club_id)).toEqual(["fb:arsenal", "fb:chelsea"]);
      expect(rows[0]!.rating).toBeGreaterThan(1500);
      expect(rows[0]!.fp).toBeCloseTo(100 * Math.exp((rows[0]!.rating - 1500) / 200), 6);

      // a dry-run push never reached the chain: the live pusher posts it again
      const data = new ApiData(db, {} as never);
      await data.recordPushes([{ ts: new Date("2026-12-13T17:11Z"), venue: "ely", clubId: "fb:arsenal", px: 120, status: "sent" }, { ts: new Date("2026-12-13T17:12Z"), venue: "ely", clubId: "fb:arsenal", px: 125, status: "dry-run" }, { ts: new Date("2026-12-13T17:12Z"), venue: "ely", clubId: "fb:chelsea", px: 90, status: "dry-run" }]);
      expect([...(await data.lastPublished("ely"))]).toEqual([["fb:arsenal", 120]]);
      expect([...(await data.lastPublished("ely", true))].sort()).toEqual([["fb:arsenal", 125], ["fb:chelsea", 90]]);
    } finally {
      await sql.end();
    }
  }, 60_000);
});

describe("large result files: one shared download, never holding up a job", () => {
  test("fresh copy shared, stale copy served while the next downloads, cold cache waits at most waitMs", async () => {
    const { cachedDownload } = await import("../src/ingest/types.ts");
    let calls = 0;
    let release: (() => void) | undefined;
    const slow = (async () => {
      calls++;
      await new Promise<void>((r) => (release = r));
      return new Response(`v${calls}`);
    }) as unknown as typeof fetch;
    const url = "https://files.example/games.csv";
    const t = Date.now();
    await expect(cachedDownload(url, slow, 60_000, t, 50)).rejects.toThrow("still downloading");
    const again = cachedDownload(url, slow, 60_000, t, 5_000); // joins the same download
    release!();
    expect(new TextDecoder().decode(await again)).toBe("v1");
    expect(calls).toBe(1);
    expect(new TextDecoder().decode(await cachedDownload(url, slow, 60_000, Date.now()))).toBe("v1"); // fresh: no fetch
    expect(calls).toBe(1);
    // stale: the old copy comes back at once and one refresh starts
    expect(new TextDecoder().decode(await cachedDownload(url, slow, 60_000, Date.now() + 120_000))).toBe("v1");
    expect(calls).toBe(2);
    release!();
    await Bun.sleep(10);
    expect(new TextDecoder().decode(await cachedDownload(url, slow, 60_000, Date.now()))).toBe("v2");
    // a failing host is an error for that round only
    const bad = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    await expect(cachedDownload("https://files.example/x.xlsx", bad)).rejects.toThrow("HTTP 404");
  });
});

describe("worker jobs side by side", () => {
  test("concurrent confirm ticks and ingests never apply a result twice", async () => {
    const { MemoryStore } = await import("../src/pipeline/store.ts");
    const store = new MemoryStore();
    const F = "fb:EPL:2026-12-13:arsenal:chelsea";
    // a slow rating write widens the window a second apply would need
    const addRatings = store.addRatings.bind(store);
    store.addRatings = async (rows) => (await Bun.sleep(20), addRatings(rows));
    const p = new ResultsPipeline({ store, book: new RatingBook({ fb: footballRule }), holds: new MemoryHolds(), pager: new MemoryPager(), sources: { fb: ["espn", "football-data.org", "thesportsdb"] } as never, scales: new ScaleSchedule(() => []) });
    const at = new Date("2026-12-13T17:00Z");
    await Promise.all(["espn", "thesportsdb", "football-data.org"].map((source) => p.observe({ fixtureId: F, source, homeScore: 2, awayScore: 1, status: "final", seenAt: at })));
    const later = new Date(at.getTime() + 11 * 60_000);
    const n = await Promise.all([p.tick(later), p.tick(later), p.evaluate(F, later), p.tick(later)]);
    expect(n.filter((x) => x === 1 || x === "apply")).toHaveLength(1);
    expect(store.ratings.filter((r) => r.resultId === F)).toHaveLength(2); // one row per club, once
  });
});

describe.skipIf(!reachable)("N-112: a tennis match seen live before its listed time starts at once", () => {
  test("start pulled back to now, status live, and never pushed later again", async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    const { sql, db } = connect(url);
    try {
      await db.insert(clubs).values([
        { id: "ten:atp-one-a", sport: "ten", name: "A One", tier: 1, active: true },
        { id: "ten:atp-two-b", sport: "ten", name: "B Two", tier: 1, active: true },
      ]);
      const dir: CalendarDirectory = { resolve: (_s, n) => ({ "atp|A One": "ten:atp-one-a", "atp|B Two": "ten:atp-two-b" })[n], addRuntime: () => {} };
      const listed = new Date("2026-12-11T16:00Z");
      let started = false;
      const src: ScheduleSource = { source: "espn", sport: "ten", fetchSchedule: async () => [{ sport: "ten", comp: "atp-hard", homeName: "atp|A One", awayName: "atp|B Two", kickoff: listed, sourceEventId: "t1", started }] };
      const at = (iso: string) => loadCalendar(db, dir, ["2026-12-11"], { ten: [src] }, fetch, new Date(iso));
      expect(await at("2026-12-11T12:00Z")).toMatchObject({ upserted: 1, startedEarly: 0 });
      const row = async () => {
        const r = (await sql`select start_ts, status from fixtures`)[0]!;
        return { start_ts: new Date(r.start_ts), status: r.status as string };
      };
      expect([(await row()).start_ts.toISOString(), (await row()).status]).toEqual([listed.toISOString(), "scheduled"]);
      // the order of play runs early: ESPN shows it under way at 14:02, two hours before its listed time
      started = true;
      expect(await at("2026-12-11T14:02Z")).toMatchObject({ startedEarly: 1 });
      expect([(await row()).start_ts.toISOString(), (await row()).status]).toEqual(["2026-12-11T14:02:00.000Z", "live"]);
      // the next passes (the listed time still 16:00) keep the earlier start
      expect(await at("2026-12-11T14:03Z")).toMatchObject({ startedEarly: 0 });
      expect((await row()).start_ts.toISOString()).toBe("2026-12-11T14:02:00.000Z");
    } finally {
      await sql.end();
    }
  });
});
