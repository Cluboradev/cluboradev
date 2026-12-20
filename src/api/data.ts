import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clubs, fixtures, pushes, ratings, resultObs, results } from "../db/schema.ts";
import { evaluateQuorum } from "../quorum/quorum.ts";
import type { Observation, ResultStatus } from "../domain/types.ts";
import { ELO, PRICE, type Sport } from "../spec/params.ts";
import { formPrice } from "../price/price-map.ts";

/**
 * A club with no rating rows yet (no seeding history: cri:afghanistan, N-061) is at the starting
 * rating until its first applied result, so its true price is the price at that rating (100). Without
 * this the pusher skipped it: 279 of 280 prices on the 46630 redeploy (N-110).
 */
export const startingRating = () => ELO.initialRating;
export const startingPrice = (sport: string | null) => formPrice(ELO.initialRating, PRICE.scale[(sport ?? "fb") as Sport] ?? PRICE.scale.fb);
import { nextFixture } from "../services/match-state.ts";

/** Read queries behind the API (B§10) and the app-facing data (B§8). */
export class ApiData {
  constructor(private db: Db, private sources: Record<Sport, readonly string[]>) {}

  async listClubs(sport?: string) {
    const where = sport ? and(eq(clubs.active, true), eq(clubs.sport, sport)) : eq(clubs.active, true);
    const rows = await this.db.select().from(clubs).where(where).orderBy(asc(clubs.sport), asc(clubs.name));
    const latest = await this.latestRatings(rows.map((r) => r.id));
    return rows.map((c) => ({ id: c.id, sport: c.sport, name: c.name, ticker: c.ticker, league: c.league, tier: c.tier, formPrice: latest.get(c.id)?.formPrice ?? startingPrice(c.sport), rating: latest.get(c.id)?.rating ?? startingRating() }));
  }

  async latestRatings(ids: string[]) {
    const m = new Map<string, { rating: number; formPrice: number; ts: Date }>();
    if (!ids.length) return m;
    const rows = await this.db.execute(sql`
      select distinct on (club_id) club_id, rating, form_price, ts from ratings r
      where club_id in ${ids} order by club_id, ts desc, (select apply_seq from results x where x.fixture_id = r.result_id) desc nulls last`);
    for (const r of rows as unknown as { club_id: string; rating: string; form_price: string; ts: Date }[])
      m.set(r.club_id, { rating: Number(r.rating), formPrice: Number(r.form_price), ts: new Date(r.ts) });
    return m;
  }

  async club(id: string, now = new Date()) {
    const [c] = await this.db.select().from(clubs).where(eq(clubs.id, id));
    if (!c) return null;
    const r = (await this.latestRatings([id])).get(id);
    const nf = await nextFixture(this.db, id, now);
    const published = await this.db.execute(sql`select distinct on (venue) venue, px, ts from pushes where club_id = ${id} and status = 'sent' order by venue, ts desc`);
    return {
      id: c.id,
      sport: c.sport,
      name: c.name,
      ticker: c.ticker,
      league: c.league,
      tier: c.tier,
      formPrice: r?.formPrice ?? startingPrice(c.sport),
      rating: r?.rating ?? startingRating(),
      updatedAt: r?.ts ?? null,
      nextFixture: nf ? { id: nf.id, home: nf.home, away: nf.away, startTs: nf.startTs, status: nf.status } : null,
      published: Object.fromEntries((published as unknown as { venue: string; px: string; ts: Date }[]).map((p) => [p.venue, { px: Number(p.px), ts: p.ts }])),
    };
  }

  async history(id: string, limit = 2000) {
    const rows = await this.db.select().from(ratings).where(eq(ratings.clubId, id)).orderBy(desc(ratings.ts), sql`(select apply_seq from results x where x.fixture_id = ${ratings.resultId}) desc nulls last`).limit(limit);
    return rows.reverse().map((r) => ({ ts: r.ts, rating: Number(r.rating), formPrice: r.formPrice == null ? null : Number(r.formPrice), resultId: r.resultId }));
  }

  async result(fixtureId: string) {
    const [f] = await this.db.select().from(fixtures).where(eq(fixtures.id, fixtureId));
    if (!f) return null;
    const obs = await this.db.select().from(resultObs).where(eq(resultObs.fixtureId, fixtureId)).orderBy(asc(resultObs.seenAt));
    const [res] = await this.db.select().from(results).where(eq(results.fixtureId, fixtureId));
    const o: Observation[] = obs.map((x) => ({ fixtureId, source: x.source!, homeScore: x.homeScore, awayScore: x.awayScore, status: x.status as ResultStatus, seenAt: x.seenAt! }));
    const srcs = this.sources[f.sport as Sport] ?? [];
    const q = o.length && srcs.length >= 3 ? evaluateQuorum(o, srcs) : { kind: "pending" as const };
    return {
      fixture: { id: f.id, sport: f.sport, home: f.home, away: f.away, startTs: f.startTs, status: f.status },
      reports: obs.map((x) => ({ source: x.source, homeScore: x.homeScore, awayScore: x.awayScore, status: x.status, seenAt: x.seenAt })),
      quorum:
        q.kind === "quorum"
          ? { outcome: "quorum", agreeing: q.agreeing, dissenting: q.dissenting, quorumAt: q.quorumAt, result: q.outcome }
          : { outcome: q.kind },
      result: res ? { homeScore: res.homeScore, awayScore: res.awayScore, status: res.status, quorumAt: res.quorumAt, appliedAt: res.appliedAt, note: res.note } : null,
    };
  }

  async truePrices(): Promise<Map<string, number>> {
    const rows = await this.db.execute(sql`select distinct on (club_id) club_id, form_price from ratings r where form_price is not null
      order by club_id, ts desc, (select apply_seq from results x where x.fixture_id = r.result_id) desc nulls last`);
    const m = new Map((rows as unknown as { club_id: string; form_price: string }[]).map((r) => [r.club_id, Number(r.form_price)]));
    for (const c of await this.db.select({ id: clubs.id, sport: clubs.sport }).from(clubs).where(eq(clubs.active, true))) if (!m.has(c.id)) m.set(c.id, startingPrice(c.sport));
    return m;
  }

  async tierClubs(tier?: 1): Promise<string[]> {
    const rows = await this.db.select({ id: clubs.id }).from(clubs).where(tier ? and(eq(clubs.active, true), eq(clubs.tier, 1)) : eq(clubs.active, true));
    return rows.map((r) => r.id);
  }

  /**
   * Last price per club the venue holds. A live pusher counts only sent prices: a dry run never
   * reached the chain, so its prices are posted again when it goes live (N-088). A dry run also
   * counts its own dry-run rows (it pushes on change, as a live run would).
   */
  async lastPublished(venue: string, includeDryRun = false): Promise<Map<string, number>> {
    const statuses = includeDryRun ? ["sent", "dry-run"] : ["sent"];
    const rows = await this.db.execute(sql`select distinct on (club_id) club_id, px from pushes where venue = ${venue} and status in ${sql.raw(`(${statuses.map((x) => `'${x}'`).join(",")})`)} order by club_id, ts desc`);
    return new Map((rows as unknown as { club_id: string; px: string }[]).map((r) => [r.club_id, Number(r.px)]));
  }

  async recordPushes(rows: { ts: Date; venue: string; clubId: string; px: number; status: string }[]) {
    if (rows.length) await this.db.insert(pushes).values(rows.map((r) => ({ ...r, px: String(r.px) })));
  }
}
