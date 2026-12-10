import { clubId } from "../domain/fixture-id.ts";

/**
 * NFL (32) and NBA (30) teams (O "What it trades"). Names and short tickers only. `codes` are the
 * abbreviations used by the seeding data and live sources (nflverse, ESPN), including former codes
 * of relocated franchises.
 */
export interface UsTeam {
  slug: string;
  name: string;
  ticker: string;
  codes: string[];
  aliases?: string[];
}

// prettier-ignore
export const NFL_TEAMS: UsTeam[] = [
  { slug: "cardinals", name: "Arizona Cardinals", ticker: "ARI", codes: ["ARI"] },
  { slug: "falcons", name: "Atlanta Falcons", ticker: "ATL", codes: ["ATL"] },
  { slug: "ravens", name: "Baltimore Ravens", ticker: "BAL", codes: ["BAL"] },
  { slug: "bills", name: "Buffalo Bills", ticker: "BUF", codes: ["BUF"] },
  { slug: "panthers", name: "Carolina Panthers", ticker: "CAR", codes: ["CAR"] },
  { slug: "bears", name: "Chicago Bears", ticker: "CHI", codes: ["CHI"] },
  { slug: "bengals", name: "Cincinnati Bengals", ticker: "CIN", codes: ["CIN"] },
  { slug: "browns", name: "Cleveland Browns", ticker: "CLE", codes: ["CLE"] },
  { slug: "cowboys", name: "Dallas Cowboys", ticker: "DAL", codes: ["DAL"] },
  { slug: "broncos", name: "Denver Broncos", ticker: "DEN", codes: ["DEN"] },
  { slug: "lions", name: "Detroit Lions", ticker: "DET", codes: ["DET"] },
  { slug: "packers", name: "Green Bay Packers", ticker: "GB", codes: ["GB"] },
  { slug: "texans", name: "Houston Texans", ticker: "HOU", codes: ["HOU"] },
  { slug: "colts", name: "Indianapolis Colts", ticker: "IND", codes: ["IND"] },
  { slug: "jaguars", name: "Jacksonville Jaguars", ticker: "JAX", codes: ["JAX", "JAC"] },
  { slug: "chiefs", name: "Kansas City Chiefs", ticker: "KC", codes: ["KC"] },
  { slug: "raiders", name: "Las Vegas Raiders", ticker: "LV", codes: ["LV", "OAK"], aliases: ["Oakland Raiders"] },
  { slug: "chargers", name: "Los Angeles Chargers", ticker: "LAC", codes: ["LAC", "SD"], aliases: ["San Diego Chargers"] },
  { slug: "rams", name: "Los Angeles Rams", ticker: "LAR", codes: ["LA", "LAR", "STL"], aliases: ["St. Louis Rams"] },
  { slug: "dolphins", name: "Miami Dolphins", ticker: "MIA", codes: ["MIA"] },
  { slug: "vikings", name: "Minnesota Vikings", ticker: "MIN", codes: ["MIN"] },
  { slug: "patriots", name: "New England Patriots", ticker: "NE", codes: ["NE"] },
  { slug: "saints", name: "New Orleans Saints", ticker: "NO", codes: ["NO"] },
  { slug: "giants", name: "New York Giants", ticker: "NYG", codes: ["NYG"] },
  { slug: "jets", name: "New York Jets", ticker: "NYJ", codes: ["NYJ"] },
  { slug: "eagles", name: "Philadelphia Eagles", ticker: "PHI", codes: ["PHI"] },
  { slug: "steelers", name: "Pittsburgh Steelers", ticker: "PIT", codes: ["PIT"] },
  { slug: "49ers", name: "San Francisco 49ers", ticker: "SF", codes: ["SF"] },
  { slug: "seahawks", name: "Seattle Seahawks", ticker: "SEA", codes: ["SEA"] },
  { slug: "buccaneers", name: "Tampa Bay Buccaneers", ticker: "TB", codes: ["TB"] },
  { slug: "titans", name: "Tennessee Titans", ticker: "TEN", codes: ["TEN"] },
  { slug: "commanders", name: "Washington Commanders", ticker: "WAS", codes: ["WAS", "WSH"], aliases: ["Washington Football Team", "Washington Redskins"] },
];

// prettier-ignore
export const NBA_TEAMS: UsTeam[] = [
  { slug: "hawks", name: "Atlanta Hawks", ticker: "ATL", codes: ["ATL"] },
  { slug: "celtics", name: "Boston Celtics", ticker: "BOS", codes: ["BOS"] },
  { slug: "nets", name: "Brooklyn Nets", ticker: "BKN", codes: ["BKN", "BRK"] },
  { slug: "hornets", name: "Charlotte Hornets", ticker: "CHA", codes: ["CHA", "CHO"] },
  { slug: "bulls", name: "Chicago Bulls", ticker: "CHI", codes: ["CHI"] },
  { slug: "cavaliers", name: "Cleveland Cavaliers", ticker: "CLE", codes: ["CLE"] },
  { slug: "mavericks", name: "Dallas Mavericks", ticker: "DAL", codes: ["DAL"] },
  { slug: "nuggets", name: "Denver Nuggets", ticker: "DEN", codes: ["DEN"] },
  { slug: "pistons", name: "Detroit Pistons", ticker: "DET", codes: ["DET"] },
  { slug: "warriors", name: "Golden State Warriors", ticker: "GSW", codes: ["GS", "GSW"] },
  { slug: "rockets", name: "Houston Rockets", ticker: "HOU", codes: ["HOU"] },
  { slug: "pacers", name: "Indiana Pacers", ticker: "IND", codes: ["IND"] },
  { slug: "clippers", name: "LA Clippers", ticker: "LAC", codes: ["LAC"], aliases: ["Los Angeles Clippers"] },
  { slug: "lakers", name: "Los Angeles Lakers", ticker: "LAL", codes: ["LAL"] },
  { slug: "grizzlies", name: "Memphis Grizzlies", ticker: "MEM", codes: ["MEM"] },
  { slug: "heat", name: "Miami Heat", ticker: "MIA", codes: ["MIA"] },
  { slug: "bucks", name: "Milwaukee Bucks", ticker: "MIL", codes: ["MIL"] },
  { slug: "timberwolves", name: "Minnesota Timberwolves", ticker: "MIN", codes: ["MIN"] },
  { slug: "pelicans", name: "New Orleans Pelicans", ticker: "NOP", codes: ["NO", "NOP"] },
  { slug: "knicks", name: "New York Knicks", ticker: "NYK", codes: ["NY", "NYK"] },
  { slug: "thunder", name: "Oklahoma City Thunder", ticker: "OKC", codes: ["OKC"] },
  { slug: "magic", name: "Orlando Magic", ticker: "ORL", codes: ["ORL"] },
  { slug: "76ers", name: "Philadelphia 76ers", ticker: "PHI", codes: ["PHI"] },
  { slug: "suns", name: "Phoenix Suns", ticker: "PHX", codes: ["PHX", "PHO"] },
  { slug: "trail-blazers", name: "Portland Trail Blazers", ticker: "POR", codes: ["POR"] },
  { slug: "kings", name: "Sacramento Kings", ticker: "SAC", codes: ["SAC"] },
  { slug: "spurs", name: "San Antonio Spurs", ticker: "SAS", codes: ["SA", "SAS"] },
  { slug: "raptors", name: "Toronto Raptors", ticker: "TOR", codes: ["TOR"] },
  { slug: "jazz", name: "Utah Jazz", ticker: "UTA", codes: ["UTAH", "UTA"] },
  { slug: "wizards", name: "Washington Wizards", ticker: "WAS", codes: ["WSH", "WAS"] },
];

/** O "Two tiers": flagship US teams at launch; the NFL wildcard is the Patriots (owner decision, N-030). */
export const NBA_FLAGSHIP = ["lakers", "warriors", "celtics"];
export const NFL_FLAGSHIP = ["cowboys", "chiefs", "patriots"];

export function codeMap(sport: "nfl" | "nba", teams: UsTeam[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const t of teams) for (const c of t.codes) m.set(c, clubId(sport, t.slug));
  return m;
}
