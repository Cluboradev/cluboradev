import type { Sport } from "../spec/params.ts";

/**
 * Fixture id convention (SPEC_NOTES N-006). The fixtures table (B§9) has no competition or
 * surface column, but the rating rules need both (football K by competition, tennis surface
 * rating, cricket ladder). They are carried in the id:
 *
 *   <sport>:<comp>:<yyyy-mm-dd>:<homeSlug>:<awaySlug>
 *
 *   comp examples: fb → EPL | LALIGA | BUND | SERIEA | LIGUE1 | UCL | CUP-<code>
 *                  ten → atp-hard | atp-clay | atp-grass | wta-hard ...
 *                  cri → ipl | intl-t20 | intl-odi | intl-test
 */
export interface FixtureKey {
  sport: Sport;
  comp: string;
  date: string;
  home: string;
  away: string;
}

export function fixtureId(k: FixtureKey): string {
  return [k.sport, k.comp, k.date, k.home, k.away].join(":");
}

export function parseFixtureId(id: string): FixtureKey {
  const p = id.split(":");
  if (p.length !== 5) throw new Error(`bad fixture id: ${id}`);
  const [sport, comp, date, home, away] = p as [Sport, string, string, string, string];
  return { sport, comp, date, home, away };
}

/** club id = <sport>:<slug> */
export function clubId(sport: Sport, slug: string): string {
  return `${sport}:${slug}`;
}

export function slugOf(clubIdOrSlug: string): string {
  const i = clubIdOrSlug.indexOf(":");
  return i < 0 ? clubIdOrSlug : clubIdOrSlug.slice(i + 1);
}
