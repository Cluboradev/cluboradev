import type { ResultStatus } from "../../domain/types.ts";
import { EspnAdapter, espnUsStatus } from "../common/espn.ts";
import { TheSportsDbAdapter, tsdbStatus } from "../common/thesportsdb.ts";
import { getJson, type SourceAdapter, type SourceReport } from "../types.ts";
import { parseCsv } from "../../history/sports.ts";
import { NFL_TEAMS, NBA_TEAMS } from "../../registry/us.ts";

/**
 * results-ingest-nfl and results-ingest-nba: three independent public sources each (B§3).
 * NFL: ESPN scoreboard, TheSportsDB, nflverse games file (open results data).
 * NBA: ESPN scoreboard, TheSportsDB, balldontlie (open results API, key from env BALLDONTLIE_API_KEY).
 */

/** TheSportsDB marks overtime as "AOT"/"OT" (mapped to final_aet by the shared mapping). */
const tsdbUs = tsdbStatus;

/** nflverse games.csv: one row per game, scores filled after the game. */
export class NflverseAdapter implements SourceAdapter {
  readonly source = "nflverse";
  readonly sport = "nfl" as const;
  private names = new Map(NFL_TEAMS.flatMap((t) => t.codes.map((c) => [c, t.name] as const)));

  parse(payload: unknown): SourceReport[] {
    const rows = typeof payload === "string" ? parseCsv(payload) : (payload as Record<string, string>[]);
    const out: SourceReport[] = [];
    for (const r of rows) {
      if (r.home_score === "" || r.away_score === "" || r.home_score == null) continue;
      const home = this.names.get(r.home_team!);
      const away = this.names.get(r.away_team!);
      if (!home || !away) continue;
      out.push({
        source: this.source,
        sport: "nfl",
        comp: r.game_type === "REG" ? "reg" : "post",
        homeName: home,
        awayName: away,
        kickoff: new Date(`${r.gameday}T${r.gametime || "12:00"}:00-05:00`),
        homeScore: Number(r.home_score),
        awayScore: Number(r.away_score),
        status: r.overtime === "1" ? "final_aet" : "final",
        sourceEventId: r.game_id,
      });
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const res = await fetcher("https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv", { headers: { "user-agent": "clubora-results/1.0" } });
    if (!res.ok) throw new Error(`nflverse HTTP ${res.status}`);
    return this.parse(parseCsv(await res.text()).filter((r) => r.gameday === date));
  }
}

/** balldontlie v1 games API (shape per its public documentation, N-035). */
interface BdlGame {
  id: number;
  date: string;
  datetime?: string | null;
  status: string;
  period: number;
  postseason: boolean;
  home_team: { abbreviation: string; full_name: string };
  visitor_team: { abbreviation: string; full_name: string };
  home_team_score: number;
  visitor_team_score: number;
}

export class BalldontlieAdapter implements SourceAdapter {
  readonly source = "balldontlie";
  readonly sport = "nba" as const;
  constructor(private key = process.env.BALLDONTLIE_API_KEY ?? "") {}

  parse(payload: unknown): SourceReport[] {
    const games = ((payload as { data?: BdlGame[] }).data ?? []) as BdlGame[];
    const out: SourceReport[] = [];
    for (const g of games) {
      if (g.status !== "Final") continue;
      const status: ResultStatus = g.period > 4 ? "final_aet" : "final";
      out.push({
        source: this.source,
        sport: "nba",
        comp: g.postseason ? "post" : "reg",
        homeName: g.home_team.full_name,
        awayName: g.visitor_team.full_name,
        kickoff: new Date(g.datetime ?? `${g.date}T00:00:00Z`),
        homeScore: g.home_team_score,
        awayScore: g.visitor_team_score,
        status,
        sourceEventId: String(g.id),
      });
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    if (!this.key) throw new Error("BALLDONTLIE_API_KEY not set (fill it in .env yourself)");
    return this.parse(await getJson(`https://api.balldontlie.io/v1/games?dates[]=${date}&per_page=100`, fetcher, { Authorization: this.key }));
  }
}

export function nflSources(): SourceAdapter[] {
  return [new EspnAdapter("nfl", { nfl: "football/nfl" }, espnUsStatus), new TheSportsDbAdapter("nfl", { nfl: "4391" }, undefined, tsdbUs), new NflverseAdapter()];
}
export function nbaSources(): SourceAdapter[] {
  return [new EspnAdapter("nba", { nba: "basketball/nba" }, espnUsStatus), new TheSportsDbAdapter("nba", { nba: "4387" }, undefined, tsdbUs), new BalldontlieAdapter()];
}
export const NFL_SOURCES = ["espn", "thesportsdb", "nflverse"] as const;
export const NBA_SOURCES = ["espn", "thesportsdb", "balldontlie"] as const;
export { NBA_TEAMS };
