import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ResultOutcome, ResultStatus } from "../domain/types.ts";
import { fixtureId } from "../domain/fixture-id.ts";
import { NFL_TEAMS, NBA_TEAMS, codeMap } from "../registry/us.ts";
import { IPL_TEAMS, IPL_DEFUNCT, CRI_NATIONS } from "../registry/cri.ts";
import { tennisPlayerSlug } from "../registry/ten.ts";
import type { HistMatch } from "./football.ts";

/** Seeding loaders for NFL, NBA, tennis and cricket (B§4 "Seeding"; sources in N-031). */
const DATA = join(import.meta.dir, "../../data/history");

export function parseCsv(text: string): Record<string, string>[] {
  const lines = text.replace(/^﻿/, "").trim().split(/\r?\n/);
  const split = (l: string) => {
    const out: string[] = [];
    let cur = "";
    let q = false;
    for (const ch of l) {
      if (ch === '"') q = !q;
      else if (ch === "," && !q) {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const h = split(lines[0]!);
  return lines.slice(1).map((l) => {
    const c = split(l);
    return Object.fromEntries(h.map((k, i) => [k, c[i] ?? ""]));
  });
}

const byDate = (a: HistMatch, b: HistMatch) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

export interface SeasonedHistory {
  matches: HistMatch[];
  /** first match date of each season (regular season), for "7 steps before Week 1 / tip-off" */
  seasonStarts: string[];
  seasons: string[];
}

/** NFL from nflverse games.csv (seasons ≥ 2016, regular season + playoffs, final scores). */
export function loadNflHistory(file = join(DATA, "nfl/games.csv"), fromSeason = 2016): SeasonedHistory {
  const codes = codeMap("nfl", NFL_TEAMS);
  const matches: HistMatch[] = [];
  const starts = new Map<string, string>();
  const seenIds = new Set<string>();
  for (const r of parseCsv(readFileSync(file, "utf8"))) {
    if (Number(r.season) < fromSeason || r.home_score === "" || r.away_score === "") continue;
    const h = codes.get(r.home_team!);
    const a = codes.get(r.away_team!);
    if (!h || !a) throw new Error(`unknown NFL code ${r.home_team}/${r.away_team}`);
    if (r.game_type === "REG" && (!starts.has(r.season!) || r.gameday! < starts.get(r.season!)!)) starts.set(r.season!, r.gameday!);
    const status: ResultStatus = r.overtime === "1" ? "final_aet" : "final";
    const id = fixtureId({ sport: "nfl", comp: r.game_type === "REG" ? "reg" : "post", date: r.gameday!, home: h.slice(4), away: a.slice(4) });
    if (seenIds.has(id)) throw new Error(`duplicate NFL fixture ${id}`);
    seenIds.add(id);
    matches.push({
      fixtureId: id,
      date: r.gameday!,
      outcome: { homeScore: Number(r.home_score), awayScore: Number(r.away_score), status },
    });
  }
  matches.sort(byDate);
  const seasons = [...starts.keys()].sort();
  return { matches, seasonStarts: seasons.map((s) => starts.get(s)!), seasons };
}

/** NBA from the ESPN-scoreboard extract (scripts/fetch-nba-history.ts). */
export function loadNbaHistory(dir = join(DATA, "nba")): SeasonedHistory {
  const codes = codeMap("nba", NBA_TEAMS);
  const matches: HistMatch[] = [];
  const seasons: string[] = [];
  const seasonStarts: string[] = [];
  const seen = new Set<string>();
  for (const f of readdirSync(dir).filter((x) => /^\d{4}-\d{2}\.csv$/.test(x)).sort()) {
    const rows = parseCsv(readFileSync(join(dir, f), "utf8"));
    let start: string | null = null;
    for (const r of rows) {
      const h = codes.get(r.home!);
      const a = codes.get(r.away!);
      if (!h || !a) continue; // exhibition opponents (e.g. international clubs) are not NBA teams
      if (r.season_type === "2" && (!start || r.date! < start)) start = r.date!;
      // two games between the same teams can fall on one UTC date (two-game series at one
      // venue); a repeat is told apart on the date part of the fixture id (N-066)
      let id = fixtureId({ sport: "nba", comp: r.season_type === "2" ? "reg" : "post", date: r.date!, home: h.slice(4), away: a.slice(4) });
      for (let k = 2; seen.has(id); k++) id = fixtureId({ sport: "nba", comp: r.season_type === "2" ? "reg" : "post", date: `${r.date}~${k}`, home: h.slice(4), away: a.slice(4) });
      seen.add(id);
      matches.push({
        fixtureId: id,
        date: r.date!,
        outcome: { homeScore: Number(r.home_score), awayScore: Number(r.away_score), status: r.status as ResultStatus },
      });
    }
    if (start) {
      seasons.push(f.slice(0, 7));
      seasonStarts.push(start);
    }
  }
  matches.sort(byDate);
  return { matches, seasons, seasonStarts };
}

/** tennis-data.co.uk completion comment → status (N-032). */
export function tennisStatus(comment: string): "final" | "retired" | "walkover" | null {
  const c = comment.trim().toLowerCase();
  if (c.startsWith("compl")) return "final";
  if (c.startsWith("r") || c.startsWith("aw") || c.startsWith("disq")) return "retired"; // match ended early, official winner known
  if (c.startsWith("walk")) return "walkover";
  return null; // cancelled / scheduled
}

export interface TennisHistory extends SeasonedHistory {
  /** latest ranking seen per player id (for the top-50 coverage lists) */
  latestRank: Map<string, { rank: number; date: string; name: string }>;
}

export function loadTennisHistory(dir = join(DATA, "ten")): TennisHistory {
  const matches: HistMatch[] = [];
  const latestRank = new Map<string, { rank: number; date: string; name: string }>();
  const seen = new Set<string>();
  for (const f of readdirSync(dir).filter((x) => /^(atp|wta)_\d{4}\.csv$/.test(x)).sort()) {
    const tour = f.slice(0, 3);
    for (const r of parseCsv(readFileSync(join(dir, f), "utf8"))) {
      const st = tennisStatus(r.comment ?? "");
      if (!st || !r.date) continue;
      const w = tennisPlayerSlug(tour, r.winner!);
      const l = tennisPlayerSlug(tour, r.loser!);
      for (const [id, rk, name] of [[w, r.wrank, r.winner], [l, r.lrank, r.loser]] as const) {
        const n = Number(rk);
        const prev = latestRank.get(`ten:${id}`);
        if (Number.isFinite(n) && n > 0 && (!prev || prev.date <= r.date)) latestRank.set(`ten:${id}`, { rank: n, date: r.date, name: name! });
      }
      const surface = (r.surface || "hard").toLowerCase();
      let id = fixtureId({ sport: "ten", comp: `${tour}-${surface}`, date: r.date, home: w, away: l });
      // a repeat pairing on the same day (rare) is told apart on the date part, never the players
      for (let k = 2; seen.has(id); k++) id = fixtureId({ sport: "ten", comp: `${tour}-${surface}`, date: `${r.date}~${k}`, home: w, away: l });
      seen.add(id);
      const sets = (x: string | undefined) => (/^\d+$/.test(x ?? "") ? Number(x) : 0);
      const ws = sets(r.wsets);
      const ls = sets(r.lsets);
      // winner is listed as home: retirements are "retired_home" (home advanced)
      const status: ResultStatus = st === "final" ? "final" : st === "walkover" ? "walkover" : "retired_home";
      // walkovers are ignored by the rating rule (B§3) and carry no score
      matches.push({ fixtureId: id, date: r.date, outcome: status === "walkover" ? { homeScore: null, awayScore: null, status } : { homeScore: ws, awayScore: ls, status } });
    }
  }
  matches.sort(byDate);
  return { matches, seasons: [], seasonStarts: [], latestRank };
}

/** Cricket from the Cricsheet extract (scripts/prep-cricket.ts). */
export function criSlug(name: string): string | undefined {
  const t = [...IPL_TEAMS, ...CRI_NATIONS].find((x) => x.name === name || x.aliases?.includes(name));
  return t?.slug ?? IPL_DEFUNCT[name];
}

/**
 * Home side for seeding (N-033): per competition class, the team that played most often in a
 * city is that city's home team; a match is "home" for that team, otherwise the listed order
 * is kept and HFA goes to the first team (as for any listed home side, N-021).
 */
function cityHomes(rows: Record<string, string>[]): Map<string, string> {
  const cnt = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const city = r.city || r.venue || "";
    if (!cnt.has(city)) cnt.set(city, new Map());
    for (const t of [r.team1!, r.team2!]) cnt.get(city)!.set(t, (cnt.get(city)!.get(t) ?? 0) + 1);
  }
  const homes = new Map<string, string>();
  for (const [city, m] of cnt) {
    const sorted = [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (sorted.length && (sorted.length === 1 || sorted[0]![1] > sorted[1]![1])) homes.set(city, sorted[0]![0]);
  }
  return homes;
}

export function cricketRowOutcome(r: Record<string, string>, homeIs1: boolean): ResultOutcome {
  const home = homeIs1 ? r.team1! : r.team2!;
  const [hRuns, aRuns] = homeIs1 ? [r.runs1, r.runs2] : [r.runs2, r.runs1];
  const sc = { homeScore: Number(hRuns), awayScore: Number(aRuns) };
  if (r.result === "no result") return { homeScore: null, awayScore: null, status: "no_result" };
  if (r.result === "draw") return { ...sc, status: "final_draw" };
  if (r.result === "tie") {
    if (!r.eliminator) return { ...sc, status: "final_tie" };
    return { ...sc, status: r.eliminator === home ? "final_so_home" : "final_so_away" };
  }
  if (r.winner) {
    const side = r.winner === home ? "home" : "away";
    if (r.by_runs) return { ...sc, status: `final_${side}_runs:${Number(r.by_runs)}` as ResultStatus };
    if (r.by_wickets) return { ...sc, status: `final_${side}_wkts:${Number(r.by_wickets)}` as ResultStatus };
    return { homeScore: side === "home" ? 1 : 0, awayScore: side === "home" ? 0 : 1, status: "awarded" };
  }
  return { homeScore: null, awayScore: null, status: "no_result" };
}

export function loadCricketHistory(dir = join(DATA, "cri")): SeasonedHistory {
  const matches: HistMatch[] = [];
  for (const [file, compOf] of [
    ["ipl.csv", () => "ipl"],
    ["intl.csv", (r: Record<string, string>) => `intl-${r.format === "T20" ? "t20" : r.format === "ODI" ? "odi" : "test"}`],
  ] as const) {
    const p = join(dir, file);
    if (!existsSync(p)) continue;
    const rows = parseCsv(readFileSync(p, "utf8"));
    const homes = cityHomes(rows);
    const seen = new Set<string>();
    for (const r of rows) {
      const s1 = criSlug(r.team1!);
      const s2 = criSlug(r.team2!);
      if (!s1 || !s2) throw new Error(`unknown cricket team ${r.team1} / ${r.team2}`);
      const ch = homes.get(r.city || r.venue || "");
      const homeIs1 = ch === r.team2 ? false : true;
      const [h, a] = homeIs1 ? [s1, s2] : [s2, s1];
      let id = fixtureId({ sport: "cri", comp: compOf(r), date: r.date!, home: h, away: a });
      for (let k = 2; seen.has(id); k++) id = fixtureId({ sport: "cri", comp: compOf(r), date: `${r.date}~${k}`, home: h, away: a });
      seen.add(id);
      matches.push({ fixtureId: id, date: r.date!, outcome: cricketRowOutcome(r, homeIs1) });
    }
  }
  matches.sort(byDate);
  return { matches, seasons: [], seasonStarts: [] };
}

