import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ResultOutcome } from "../domain/types.ts";
import { fixtureId } from "../domain/fixture-id.ts";
import { FbNameResolver, fbSlug, type FbLeague } from "../registry/fb.ts";
import { looseKey, slugify } from "../registry/names.ts";
import { parseClFile, FIVE_COUNTRIES } from "./openfootball-cl.ts";

/**
 * Football seeding history (B§4 "Seeding"): 10 completed seasons (2016-17 … 2025-26) of the five
 * leagues (football-data.co.uk) and the Champions League (openfootball), plus 2026-27 to date.
 * Domestic cups are not in either source (N-015).
 */
export interface HistMatch {
  fixtureId: string;
  date: string;
  outcome: ResultOutcome;
}

export const DIV_TO_LEAGUE: Record<string, FbLeague> = { E0: "EPL", SP1: "LALIGA", D1: "BUND", I1: "SERIEA", F1: "LIGUE1" };
export const DEFAULT_HISTORY_DIR = join(import.meta.dir, "../../data/history/fb");

function isoDate(ddmmyy: string): string {
  const [d, m, y] = ddmmyy.split("/");
  const yyyy = y!.length === 2 ? `20${y}` : y!;
  return `${yyyy}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}`;
}

export function shadowSlug(name: string, country: string): string {
  return `x-${slugify(looseKey(name))}-${country.toLowerCase()}`;
}

export interface FootballHistory {
  matches: HistMatch[];
  fdNames: Set<string>;
  shadow: Map<string, string>; // slug → display name (CL opponents outside the five leagues)
  seasons: string[];
}

export function loadFootballHistory(dir = DEFAULT_HISTORY_DIR): FootballHistory {
  const matches: HistMatch[] = [];
  const fdNames = new Set<string>();
  const leagueFiles = readdirSync(join(dir, "leagues")).filter((f) => f.endsWith(".csv")).sort();
  const rows: { div: string; date: string; h: string; a: string; hs: number; as: number }[] = [];
  for (const f of leagueFiles) {
    const lines = readFileSync(join(dir, "leagues", f), "utf8").trim().split(/\r?\n/).slice(1) as string[];
    for (const l of lines) {
      const [div, date, h, a, hs, as] = l.split(",");
      if (!div || !date || !h || !a || hs === "" || as === "") continue;
      fdNames.add(h);
      fdNames.add(a);
      rows.push({ div, date: isoDate(date), h, a, hs: Number(hs), as: Number(as) });
    }
  }
  for (const r of rows) {
    matches.push({
      fixtureId: fixtureId({ sport: "fb", comp: DIV_TO_LEAGUE[r.div]!, date: r.date, home: fbSlug(r.h), away: fbSlug(r.a) }),
      date: r.date,
      outcome: { homeScore: r.hs, awayScore: r.as, status: "final" },
    });
  }

  const resolver = new FbNameResolver(fdNames);
  const shadow = new Map<string, string>();
  const slugFor = (name: string, country: string) => {
    if (FIVE_COUNTRIES.has(country)) {
      const fd = resolver.resolve(name);
      if (!fd) throw new Error(`unresolved CL club ${name} (${country})`);
      return fbSlug(fd);
    }
    const s = shadowSlug(name, country);
    if (!shadow.has(s)) shadow.set(s, name);
    return s;
  };
  const clFiles = readdirSync(join(dir, "ucl")).filter((f) => f.endsWith(".txt")).sort();
  for (const f of clFiles) {
    const text = readFileSync(join(dir, "ucl", f), "utf8") as string;
    for (const m of parseClFile(text, Number(f.slice(0, 4)))) {
      matches.push({
        fixtureId: fixtureId({ sport: "fb", comp: "UCL", date: m.date, home: slugFor(m.home, m.homeCountry), away: slugFor(m.away, m.awayCountry) }),
        date: m.date,
        outcome: { homeScore: m.homeScore, awayScore: m.awayScore, status: m.status },
      });
    }
  }
  // stable chronological order; same-day order: file order (leagues first, then CL)
  matches.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  const seasons = [...new Set(leagueFiles.map((f) => f.slice(0, 4)))];
  return { matches, fdNames, shadow, seasons };
}
