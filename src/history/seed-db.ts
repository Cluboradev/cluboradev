import { sql as dsql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clubs, fixtures, ratings, results } from "../db/schema.ts";
import { FB_CLUBS_2026_27, FB_FLAGSHIP_FD, fbClubId } from "../registry/fb.ts";
import { parseFixtureId, clubId } from "../domain/fixture-id.ts";
import { formPrice } from "../price/price-map.ts";
import { PRICE } from "../spec/params.ts";
import { loadFootballHistory } from "./football.ts";
import { replayFootball } from "./replay.ts";

/**
 * Writes the football seeding replay into the B§9 tables: clubs (96 markets active, tier 1 for the
 * flagships, tier 2 otherwise; former top-flight and shadow clubs inactive), historical fixtures
 * and results, and the full rating history with Form Prices.
 */
export async function seedFootball(db: Db) {
  const hist = loadFootballHistory();
  const r = replayFootball(hist.matches, true);
  const active = new Set(FB_CLUBS_2026_27.map((c) => fbClubId(c.fd)));
  const flagship = new Set(FB_FLAGSHIP_FD.map(fbClubId));

  await db.execute(dsql`delete from ratings where club_id like 'fb:%'`);
  await db.execute(dsql`delete from results where fixture_id like 'fb:%'`);
  await db.execute(dsql`delete from fixtures where sport = 'fb'`);
  await db.execute(dsql`delete from clubs where sport = 'fb'`);

  const clubRows = [
    ...FB_CLUBS_2026_27.map((c) => ({ id: fbClubId(c.fd), sport: "fb", name: c.name, ticker: c.ticker, league: c.league, tier: flagship.has(fbClubId(c.fd)) ? 1 : 2, hcAsset: null, active: true })),
    ...[...hist.fdNames].filter((n) => !active.has(fbClubId(n))).map((n) => ({ id: fbClubId(n), sport: "fb", name: n, ticker: null, league: null, tier: null, hcAsset: null, active: false })),
    ...[...hist.shadow].map(([slug, name]) => ({ id: clubId("fb", slug), sport: "fb", name, ticker: null, league: null, tier: null, hcAsset: null, active: false })),
  ];
  await db.insert(clubs).values(clubRows);

  const chunk = <T,>(xs: T[], n = 4000) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
  for (const c of chunk(hist.matches)) {
    await db.insert(fixtures).values(c.map((m) => {
      const k = parseFixtureId(m.fixtureId);
      return { id: m.fixtureId, sport: "fb", home: clubId("fb", k.home), away: clubId("fb", k.away), startTs: new Date(`${m.date}T12:00:00Z`), status: "final" };
    }));
    await db.insert(results).values(c.map((m) => ({ fixtureId: m.fixtureId, homeScore: m.outcome.homeScore, awayScore: m.outcome.awayScore, status: m.outcome.status, quorumAt: null, appliedAt: new Date(`${m.date}T12:00:00Z`), note: "seeding replay" })));
  }
  for (const c of chunk(r.changes, 5000))
    await db.insert(ratings).values(c.map((x) => ({ clubId: x.series, ts: x.ts, rating: String(x.after), formPrice: String(formPrice(x.after, PRICE.scale.fb)), resultId: x.resultId })));
  return { clubs: clubRows.length, fixtures: hist.matches.length, ratings: r.changes.length };
}

/**
 * Seeds NFL, NBA, tennis and cricket the same way: clubs (markets active with their tier, other
 * rated entities inactive), historical fixtures and results, and the rating history.
 */
export async function seedSport(db: Db, sport: "nfl" | "nba" | "ten" | "cri") {
  const { loadNflHistory, loadNbaHistory, loadTennisHistory, loadCricketHistory } = await import("./sports.ts");
  const { replaySport } = await import("./replay-sport.ts");
  const { marketCatalog } = await import("../markets/catalog.ts");
  const h = sport === "nfl" ? loadNflHistory() : sport === "nba" ? loadNbaHistory() : sport === "ten" ? loadTennisHistory() : loadCricketHistory();
  const r = replaySport(sport, h.matches, h.seasonStarts, true);
  const markets = marketCatalog().filter((m) => m.sport === sport);
  const active = new Map(markets.map((m) => [m.clubId, m]));

  await db.execute(dsql`delete from ratings where club_id like ${sport + ":%"}`);
  await db.execute(dsql`delete from results where fixture_id like ${sport + ":%"}`);
  await db.execute(dsql`delete from fixtures where sport = ${sport}`);
  await db.execute(dsql`delete from clubs where sport = ${sport}`);

  const series = [...r.book.all().keys()].filter((k) => !k.includes("@"));
  const clubRows = [
    ...markets.map((m) => ({ id: m.clubId, sport, name: m.name, ticker: m.ticker, league: m.league, tier: m.tier, hcAsset: null, active: true })),
    ...series.filter((id) => !active.has(id)).map((id) => ({ id, sport, name: id.slice(sport.length + 1), ticker: null, league: null, tier: null, hcAsset: null, active: false })),
  ];
  const chunk = <T,>(xs: T[], n = 4000) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
  for (const c of chunk(clubRows)) await db.insert(clubs).values(c);
  for (const c of chunk(h.matches)) {
    await db.insert(fixtures).values(c.map((m) => {
      const k = parseFixtureId(m.fixtureId);
      return { id: m.fixtureId, sport, home: clubId(sport, k.home), away: clubId(sport, k.away), startTs: new Date(`${m.date.slice(0, 10)}T12:00:00Z`), status: "final" };
    }));
    await db.insert(results).values(c.map((m) => ({ fixtureId: m.fixtureId, homeScore: m.outcome.homeScore, awayScore: m.outcome.awayScore, status: m.outcome.status, quorumAt: null, appliedAt: new Date(`${m.date.slice(0, 10)}T12:00:00Z`), note: "seeding replay" })));
  }
  for (const c of chunk(r.changes, 5000))
    await db.insert(ratings).values(c.map((x) => ({ clubId: x.series, ts: x.ts, rating: String(x.after), formPrice: x.series.includes("@") ? null : String(formPrice(x.after, PRICE.scale[sport])), resultId: x.resultId })));
  return { clubs: clubRows.length, fixtures: h.matches.length, ratings: r.changes.length };
}
