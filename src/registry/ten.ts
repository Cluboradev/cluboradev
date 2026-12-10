import { slugify, stripAccents } from "./names.ts";

/**
 * Tennis players (O "What it trades": ATP top 50 and WTA top 50). Players are identified by tour
 * + surname + first initial, the form used by the seeding data ("Sinner J."). The coverage list is
 * the latest ranking in the seeding data (N-034). Names only: no images (O "Honest limits").
 */
export function tennisPlayerSlug(tour: string, dataName: string): string {
  // "Auger-Aliassime F." → surname "Auger-Aliassime", initial "F"
  const parts = dataName.trim().split(/\s+/);
  const initials = parts.length > 1 && /\.$/.test(parts.at(-1)!) ? parts.pop()! : "";
  const surname = parts.join(" ");
  return `${tour}-${slugify(surname)}-${slugify(initials.charAt(0))}`.replace(/-$/, "");
}

/**
 * Keys under which a live source's display name ("Jannik Sinner", "Wang Xiyu") may match a
 * seeding name: given-name-first and surname-first orders.
 */
export function tennisNameKeys(tour: string, displayName: string): string[] {
  const parts = stripAccents(displayName).trim().split(/\s+/);
  if (parts.length < 2) return [`${tour}-${slugify(displayName)}`];
  const first = parts[0]!;
  const rest = parts.slice(1).join(" ");
  const last = parts.at(-1)!;
  const head = parts.slice(0, -1).join(" ");
  return [`${tour}-${slugify(rest)}-${slugify(first.charAt(0))}`, `${tour}-${slugify(head)}-${slugify(last.charAt(0))}`];
}

export const TEN_TOP_N = 50;

/** Ticker from the surname (e.g. SINNER); unique within the tour list (N-034). */
export function tennisTicker(dataName: string, taken: Set<string>): string {
  const parts = dataName.trim().split(/\s+/);
  if (parts.length > 1 && /\.$/.test(parts.at(-1)!)) parts.pop();
  let base = stripAccents(parts.join("")).toUpperCase().replace(/[^A-Z]/g, "").slice(0, 8);
  let t = base;
  for (let i = 2; taken.has(t); i++) t = `${base.slice(0, 7)}${i}`;
  taken.add(t);
  return t;
}

export interface TennisListing {
  id: string; // ten:<tour>-<surname>-<initial>
  tour: "atp" | "wta";
  name: string; // as in the seeding data, e.g. "Sinner J."
  ticker: string;
  rank: number;
}

/** ATP top 50 and WTA top 50 by the latest ranking in the seeding data (N-034). */
export function tennisCoverage(latestRank: Map<string, { rank: number; date: string; name: string }>, n = TEN_TOP_N): TennisListing[] {
  const out: TennisListing[] = [];
  for (const tour of ["atp", "wta"] as const) {
    const lastDate = [...latestRank].filter(([id]) => id.startsWith(`ten:${tour}-`)).reduce((m, [, v]) => (v.date > m ? v.date : m), "");
    // players ranked within the last 120 days of the data, ordered by their latest rank
    const cutoff = new Date(Date.parse(lastDate) - 120 * 86_400_000).toISOString().slice(0, 10);
    const ranked = [...latestRank].filter(([id, v]) => id.startsWith(`ten:${tour}-`) && v.date >= cutoff).sort((a, b) => a[1].rank - b[1].rank || (a[0] < b[0] ? -1 : 1));
    const taken = new Set<string>();
    for (const [id, v] of ranked.slice(0, n)) out.push({ id, tour, name: v.name, ticker: tennisTicker(v.name, taken), rank: v.rank });
  }
  return out;
}
