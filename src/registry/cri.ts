/**
 * Cricket (O "What it trades"): all 10 IPL franchises and the 12 full-member national teams.
 * Separate ladders (B§4): IPL → T20-franchise ladder; national teams → international ladder.
 */
export interface CriTeam {
  slug: string;
  name: string;
  ticker: string;
  ladder: "t20-franchise" | "international";
  aliases?: string[];
}

// prettier-ignore
export const IPL_TEAMS: CriTeam[] = [
  { slug: "chennai-super-kings", name: "Chennai Super Kings", ticker: "CSK", ladder: "t20-franchise" },
  { slug: "delhi-capitals", name: "Delhi Capitals", ticker: "DC", ladder: "t20-franchise", aliases: ["Delhi Daredevils"] },
  { slug: "gujarat-titans", name: "Gujarat Titans", ticker: "GT", ladder: "t20-franchise" },
  { slug: "kolkata-knight-riders", name: "Kolkata Knight Riders", ticker: "KKR", ladder: "t20-franchise" },
  { slug: "lucknow-super-giants", name: "Lucknow Super Giants", ticker: "LSG", ladder: "t20-franchise" },
  { slug: "mumbai-indians", name: "Mumbai Indians", ticker: "MI", ladder: "t20-franchise" },
  { slug: "punjab-kings", name: "Punjab Kings", ticker: "PBKS", ladder: "t20-franchise", aliases: ["Kings XI Punjab"] },
  { slug: "rajasthan-royals", name: "Rajasthan Royals", ticker: "RR", ladder: "t20-franchise" },
  { slug: "royal-challengers-bengaluru", name: "Royal Challengers Bengaluru", ticker: "RCB", ladder: "t20-franchise", aliases: ["Royal Challengers Bangalore"] },
  { slug: "sunrisers-hyderabad", name: "Sunrisers Hyderabad", ticker: "SRH", ladder: "t20-franchise" },
];

/** Former IPL franchises in the seeding window: rated, never markets. */
export const IPL_DEFUNCT: Record<string, string> = {
  "Gujarat Lions": "gujarat-lions",
  "Rising Pune Supergiant": "rising-pune-supergiant",
  "Rising Pune Supergiants": "rising-pune-supergiant",
};

// prettier-ignore
export const CRI_NATIONS: CriTeam[] = [
  { slug: "afghanistan", name: "Afghanistan", ticker: "AFG", ladder: "international" },
  { slug: "australia", name: "Australia", ticker: "AUS", ladder: "international" },
  { slug: "bangladesh", name: "Bangladesh", ticker: "BAN", ladder: "international" },
  { slug: "england", name: "England", ticker: "ENG", ladder: "international" },
  { slug: "india", name: "India", ticker: "IND", ladder: "international" },
  { slug: "ireland", name: "Ireland", ticker: "IRE", ladder: "international" },
  { slug: "new-zealand", name: "New Zealand", ticker: "NZ", ladder: "international" },
  { slug: "pakistan", name: "Pakistan", ticker: "PAK", ladder: "international" },
  { slug: "south-africa", name: "South Africa", ticker: "SA", ladder: "international" },
  { slug: "sri-lanka", name: "Sri Lanka", ticker: "SL", ladder: "international" },
  { slug: "west-indies", name: "West Indies", ticker: "WI", ladder: "international" },
  { slug: "zimbabwe", name: "Zimbabwe", ticker: "ZIM", ladder: "international" },
];

export const CRI_FLAGSHIP = ["india"];
export const CRI_TEAMS = [...IPL_TEAMS, ...CRI_NATIONS];
