import { clubId } from "../domain/fixture-id.ts";
import { looseKey, slugify } from "./names.ts";

/**
 * Football clubs. Coverage (O "What it trades"): every club in the Premier League, La Liga,
 * Bundesliga, Serie A and Ligue 1 (96) for season 2026-27. Names and short tickers only
 * (O "What we don't say"). Tickers are our own choice (N-014).
 *
 * The canonical slug is derived from the football-data.co.uk name, the seeding source.
 * aliases: other spellings used by the live sources and the Champions League history.
 */
export type FbLeague = "EPL" | "LALIGA" | "BUND" | "SERIEA" | "LIGUE1";

export interface FbClub {
  fd: string; // football-data.co.uk name
  name: string;
  ticker: string;
  league: FbLeague;
  aliases?: string[];
}

// prettier-ignore
export const FB_CLUBS_2026_27: FbClub[] = [
  // Premier League (20)
  { fd: "Arsenal", name: "Arsenal", ticker: "ARS", league: "EPL" },
  { fd: "Aston Villa", name: "Aston Villa", ticker: "AVL", league: "EPL" },
  { fd: "Bournemouth", name: "Bournemouth", ticker: "BOU", league: "EPL", aliases: ["AFC Bournemouth"] },
  { fd: "Brentford", name: "Brentford", ticker: "BRE", league: "EPL" },
  { fd: "Brighton", name: "Brighton & Hove Albion", ticker: "BHA", league: "EPL", aliases: ["Brighton and Hove Albion"] },
  { fd: "Chelsea", name: "Chelsea", ticker: "CHE", league: "EPL" },
  { fd: "Coventry", name: "Coventry City", ticker: "COV", league: "EPL" },
  { fd: "Crystal Palace", name: "Crystal Palace", ticker: "CRY", league: "EPL" },
  { fd: "Everton", name: "Everton", ticker: "EVE", league: "EPL" },
  { fd: "Fulham", name: "Fulham", ticker: "FUL", league: "EPL" },
  { fd: "Hull", name: "Hull City", ticker: "HUL", league: "EPL" },
  { fd: "Ipswich", name: "Ipswich Town", ticker: "IPS", league: "EPL" },
  { fd: "Leeds", name: "Leeds United", ticker: "LEE", league: "EPL" },
  { fd: "Liverpool", name: "Liverpool", ticker: "LIV", league: "EPL" },
  { fd: "Man City", name: "Manchester City", ticker: "MCI", league: "EPL" },
  { fd: "Man United", name: "Manchester United", ticker: "MUN", league: "EPL", aliases: ["Man Utd"] },
  { fd: "Newcastle", name: "Newcastle United", ticker: "NEW", league: "EPL" },
  { fd: "Nott'm Forest", name: "Nottingham Forest", ticker: "NFO", league: "EPL" },
  { fd: "Sunderland", name: "Sunderland", ticker: "SUN", league: "EPL" },
  { fd: "Tottenham", name: "Tottenham Hotspur", ticker: "TOT", league: "EPL" },
  // La Liga (20)
  { fd: "Alaves", name: "Alavés", ticker: "ALA", league: "LALIGA", aliases: ["Deportivo Alavés"] },
  { fd: "Ath Bilbao", name: "Athletic Club", ticker: "ATH", league: "LALIGA", aliases: ["Athletic Bilbao"] },
  { fd: "Ath Madrid", name: "Atlético Madrid", ticker: "ATM", league: "LALIGA", aliases: ["Club Atlético de Madrid", "Atletico de Madrid"] },
  { fd: "Barcelona", name: "Barcelona", ticker: "BAR", league: "LALIGA" },
  // ticker avoids the word list in O "What we don't say" (N-014)
  { fd: "Betis", name: "Real Betis", ticker: "RBE", league: "LALIGA", aliases: ["Real Betis Balompié"] },
  { fd: "Celta", name: "Celta Vigo", ticker: "CEL", league: "LALIGA", aliases: ["RC Celta", "Celta de Vigo"] },
  { fd: "Elche", name: "Elche", ticker: "ELC", league: "LALIGA" },
  { fd: "Espanol", name: "Espanyol", ticker: "ESP", league: "LALIGA", aliases: ["RCD Espanyol de Barcelona"] },
  { fd: "Getafe", name: "Getafe", ticker: "GET", league: "LALIGA" },
  { fd: "La Coruna", name: "Deportivo La Coruña", ticker: "DEP", league: "LALIGA", aliases: ["Deportivo de La Coruña", "RC Deportivo"] },
  { fd: "Levante", name: "Levante", ticker: "LEV", league: "LALIGA" },
  { fd: "Malaga", name: "Málaga", ticker: "MAL", league: "LALIGA" },
  { fd: "Osasuna", name: "Osasuna", ticker: "OSA", league: "LALIGA", aliases: ["CA Osasuna"] },
  { fd: "Real Madrid", name: "Real Madrid", ticker: "RMA", league: "LALIGA" },
  { fd: "Santander", name: "Racing Santander", ticker: "RAC", league: "LALIGA", aliases: ["Real Racing Club"] },
  { fd: "Sevilla", name: "Sevilla", ticker: "SEV", league: "LALIGA" },
  { fd: "Sociedad", name: "Real Sociedad", ticker: "RSO", league: "LALIGA", aliases: ["Real Sociedad de Fútbol"] },
  { fd: "Valencia", name: "Valencia", ticker: "VAL", league: "LALIGA" },
  { fd: "Vallecano", name: "Rayo Vallecano", ticker: "RAY", league: "LALIGA", aliases: ["Rayo Vallecano de Madrid"] },
  { fd: "Villarreal", name: "Villarreal", ticker: "VIL", league: "LALIGA" },
  // Bundesliga (18)
  { fd: "Augsburg", name: "Augsburg", ticker: "AUG", league: "BUND" },
  { fd: "Bayern Munich", name: "Bayern Munich", ticker: "BAY", league: "BUND", aliases: ["Bayern München", "FC Bayern München"] },
  { fd: "Dortmund", name: "Borussia Dortmund", ticker: "BVB", league: "BUND" },
  { fd: "Ein Frankfurt", name: "Eintracht Frankfurt", ticker: "SGE", league: "BUND" },
  { fd: "Elversberg", name: "SV Elversberg", ticker: "ELV", league: "BUND" },
  { fd: "FC Koln", name: "1. FC Köln", ticker: "KOE", league: "BUND", aliases: ["FC Cologne", "Köln", "Cologne"] },
  { fd: "Freiburg", name: "SC Freiburg", ticker: "SCF", league: "BUND" },
  { fd: "Hamburg", name: "Hamburger SV", ticker: "HSV", league: "BUND", aliases: ["Hamburg SV"] },
  { fd: "Hoffenheim", name: "TSG Hoffenheim", ticker: "TSG", league: "BUND", aliases: ["TSG 1899 Hoffenheim"] },
  { fd: "Leverkusen", name: "Bayer Leverkusen", ticker: "B04", league: "BUND", aliases: ["Bayer 04 Leverkusen"] },
  { fd: "M'gladbach", name: "Borussia Mönchengladbach", ticker: "BMG", league: "BUND", aliases: ["Bor. Mönchengladbach", "Mönchengladbach"] },
  { fd: "Mainz", name: "Mainz 05", ticker: "M05", league: "BUND", aliases: ["1. FSV Mainz 05", "Mainz"] },
  { fd: "Paderborn", name: "SC Paderborn", ticker: "SCP", league: "BUND", aliases: ["SC Paderborn 07"] },
  { fd: "RB Leipzig", name: "RB Leipzig", ticker: "RBL", league: "BUND" },
  { fd: "Schalke 04", name: "Schalke 04", ticker: "S04", league: "BUND", aliases: ["FC Schalke 04", "Schalke"] },
  { fd: "Stuttgart", name: "VfB Stuttgart", ticker: "VFB", league: "BUND" },
  { fd: "Union Berlin", name: "Union Berlin", ticker: "FCU", league: "BUND", aliases: ["1. FC Union Berlin"] },
  { fd: "Werder Bremen", name: "Werder Bremen", ticker: "SVW", league: "BUND", aliases: ["SV Werder Bremen"] },
  // Serie A (20)
  { fd: "Atalanta", name: "Atalanta", ticker: "ATA", league: "SERIEA" },
  { fd: "Bologna", name: "Bologna", ticker: "BOL", league: "SERIEA" },
  { fd: "Cagliari", name: "Cagliari", ticker: "CAG", league: "SERIEA" },
  { fd: "Como", name: "Como", ticker: "COM", league: "SERIEA", aliases: ["Como 1907"] },
  { fd: "Fiorentina", name: "Fiorentina", ticker: "FIO", league: "SERIEA", aliases: ["ACF Fiorentina"] },
  { fd: "Frosinone", name: "Frosinone", ticker: "FRO", league: "SERIEA" },
  { fd: "Genoa", name: "Genoa", ticker: "GEN", league: "SERIEA" },
  { fd: "Inter", name: "Inter", ticker: "INT", league: "SERIEA", aliases: ["FC Internazionale Milano", "Internazionale", "Inter Milan"] },
  { fd: "Juventus", name: "Juventus", ticker: "JUV", league: "SERIEA" },
  { fd: "Lazio", name: "Lazio", ticker: "LAZ", league: "SERIEA", aliases: ["Lazio Roma"] },
  { fd: "Lecce", name: "Lecce", ticker: "LEC", league: "SERIEA" },
  { fd: "Milan", name: "Milan", ticker: "MIL", league: "SERIEA", aliases: ["AC Milan"] },
  { fd: "Monza", name: "Monza", ticker: "MON", league: "SERIEA" },
  { fd: "Napoli", name: "Napoli", ticker: "NAP", league: "SERIEA" },
  { fd: "Parma", name: "Parma", ticker: "PAR", league: "SERIEA" },
  { fd: "Roma", name: "Roma", ticker: "ROM", league: "SERIEA" },
  { fd: "Sassuolo", name: "Sassuolo", ticker: "SAS", league: "SERIEA" },
  { fd: "Torino", name: "Torino", ticker: "TOR", league: "SERIEA" },
  { fd: "Udinese", name: "Udinese", ticker: "UDI", league: "SERIEA" },
  { fd: "Venezia", name: "Venezia", ticker: "VEN", league: "SERIEA" },
  // Ligue 1 (18)
  { fd: "Angers", name: "Angers", ticker: "ANG", league: "LIGUE1", aliases: ["Angers SCO"] },
  { fd: "Auxerre", name: "Auxerre", ticker: "AUX", league: "LIGUE1", aliases: ["AJ Auxerre"] },
  { fd: "Brest", name: "Brest", ticker: "SB29", league: "LIGUE1", aliases: ["Stade Brestois 29", "Stade Brestois"] },
  { fd: "Le Havre", name: "Le Havre", ticker: "HAC", league: "LIGUE1", aliases: ["Le Havre AC"] },
  { fd: "Le Mans", name: "Le Mans", ticker: "LMS", league: "LIGUE1" },
  { fd: "Lens", name: "Lens", ticker: "RCL", league: "LIGUE1", aliases: ["Racing Club de Lens", "RC Lens"] },
  { fd: "Lille", name: "Lille", ticker: "LIL", league: "LIGUE1", aliases: ["Lille OSC", "LOSC Lille"] },
  { fd: "Lorient", name: "Lorient", ticker: "LOR", league: "LIGUE1" },
  { fd: "Lyon", name: "Lyon", ticker: "OL", league: "LIGUE1", aliases: ["Olympique Lyonnais"] },
  { fd: "Marseille", name: "Marseille", ticker: "OM", league: "LIGUE1", aliases: ["Olympique de Marseille", "Olympique Marseille"] },
  { fd: "Monaco", name: "Monaco", ticker: "ASM", league: "LIGUE1" },
  { fd: "Nice", name: "Nice", ticker: "NIC", league: "LIGUE1", aliases: ["OGC Nice"] },
  { fd: "Paris FC", name: "Paris FC", ticker: "PFC", league: "LIGUE1" },
  { fd: "Paris SG", name: "Paris Saint-Germain", ticker: "PSG", league: "LIGUE1" },
  { fd: "Rennes", name: "Rennes", ticker: "REN", league: "LIGUE1", aliases: ["Stade Rennais", "Stade Rennais FC"] },
  { fd: "Strasbourg", name: "Strasbourg", ticker: "RCS", league: "LIGUE1", aliases: ["RC Strasbourg Alsace"] },
  { fd: "Toulouse", name: "Toulouse", ticker: "TFC", league: "LIGUE1" },
  { fd: "Troyes", name: "Troyes", ticker: "ESTAC", league: "LIGUE1", aliases: ["ES Troyes AC"] },
];

/** O "Two tiers": flagship football clubs listed on HIP-3 at launch. */
export const FB_FLAGSHIP_FD = ["Real Madrid", "Barcelona", "Man City", "Liverpool", "Arsenal", "Man United", "Bayern Munich"];

/**
 * Former top-flight clubs seen in the 10-season history, and clubs from the five countries that
 * appear in Champions League history, mapped to their football-data name.
 */
export const FB_HISTORIC_ALIASES: Record<string, string> = {
  "Aston Villa FC": "Aston Villa",
  "Leicester City": "Leicester",
  "Girona FC": "Girona",
  "VfL Wolfsburg": "Wolfsburg",
  "West Ham United": "West Ham",
  "Wolverhampton Wanderers": "Wolves",
};

export const fbSlug = (fdName: string) => slugify(fdName);
export const fbClubId = (fdName: string) => clubId("fb", fbSlug(fdName));

/** Resolves any known spelling to a canonical football-data name. */
export class FbNameResolver {
  private byKey = new Map<string, string>();

  constructor(knownFdNames: Iterable<string>) {
    for (const fd of knownFdNames) this.add(fd, fd);
    for (const c of FB_CLUBS_2026_27) {
      this.add(c.fd, c.fd);
      this.add(c.name, c.fd);
      for (const a of c.aliases ?? []) this.add(a, c.fd);
    }
    for (const [a, fd] of Object.entries(FB_HISTORIC_ALIASES)) this.add(a, fd);
  }

  private add(name: string, fd: string) {
    const k = looseKey(name);
    const prev = this.byKey.get(k);
    if (prev && prev !== fd) throw new Error(`alias collision: "${name}" → ${fd} vs ${prev}`);
    this.byKey.set(k, fd);
  }

  resolve(name: string): string | undefined {
    return this.byKey.get(looseKey(name));
  }
}
