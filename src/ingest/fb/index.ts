import { EspnAdapter } from "../common/espn.ts";
import { TheSportsDbAdapter } from "../common/thesportsdb.ts";
import { FootballDataOrgAdapter } from "./football-data-org.ts";
import type { SourceAdapter } from "../types.ts";

/** results-ingest-fb: three independent public sources (B§3). */
export const FB_ESPN_LEAGUES: Record<string, string> = {
  EPL: "soccer/eng.1",
  LALIGA: "soccer/esp.1",
  BUND: "soccer/ger.1",
  SERIEA: "soccer/ita.1",
  LIGUE1: "soccer/fra.1",
  UCL: "soccer/uefa.champions",
  "CUP-FA": "soccer/eng.fa",
  "CUP-EFL": "soccer/eng.league_cup",
  "CUP-CDR": "soccer/esp.copa_del_rey",
  "CUP-DFB": "soccer/ger.dfb_pokal",
  "CUP-CI": "soccer/ita.coppa_italia",
  "CUP-CDF": "soccer/fra.coupe_de_france",
};

export const FB_TSDB_LEAGUES: Record<string, string> = {
  EPL: "4328",
  LALIGA: "4335",
  BUND: "4331",
  SERIEA: "4332",
  LIGUE1: "4334",
  UCL: "4480",
};

export function footballSources(): SourceAdapter[] {
  return [new EspnAdapter("fb", FB_ESPN_LEAGUES), new FootballDataOrgAdapter(), new TheSportsDbAdapter("fb", FB_TSDB_LEAGUES)];
}

export const FB_SOURCES = ["espn", "football-data.org", "thesportsdb"] as const;
