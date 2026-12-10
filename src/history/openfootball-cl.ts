import type { ResultStatus } from "../domain/types.ts";

/**
 * Parser for openfootball Champions League text files (CC0, github.com/openfootball/champions-league).
 * Used only for seeding (B§4 "Seeding"). Final scores only; half-time scores are discarded.
 */
export interface ClMatch {
  date: string; // yyyy-mm-dd
  home: string;
  homeCountry: string;
  away: string;
  awayCountry: string;
  homeScore: number;
  awayScore: number;
  status: ResultStatus;
}

const MONTHS: Record<string, number> = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const DATE_RE = /^\s*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+([A-Z][a-z]{2})\s+(\d{1,2})(?:\s+(\d{4}))?\s*$/;
const MATCH_RE = /^\s*(?:\d{1,2}[:.]\d{2}\s+)?(.+?)\s+\(([A-Z]{3})\)\s+v\s+(.+?)\s+\(([A-Z]{3})\)\s+(.*)$/;
const PEN_RE = /^(\d+)-(\d+)\s+pen\.\s+(\d+)-(\d+)\s+a\.e\.t\./;
const AET_RE = /^(\d+)-(\d+)\s+a\.e\.t\./;
const FT_RE = /^(\d+)-(\d+)(?:\s|$)/;

export function parseClFile(text: string, seasonStartYear: number): ClMatch[] {
  const out: ClMatch[] = [];
  let lastExplicitYear = seasonStartYear;
  let date: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line || line.startsWith("#") || line.startsWith("=") || line.startsWith("▪")) continue;
    const dm = DATE_RE.exec(line);
    if (dm) {
      const mon = MONTHS[dm[1]!]!;
      // groups restart at September, so the year comes from the season, not from month order:
      // Jul–Dec → first calendar year, Jan–Jun → second, unless the file already moved to the
      // second year explicitly (e.g. the August 2020 finals of 2019-20)
      let year: number;
      if (dm[3]) year = lastExplicitYear = Number(dm[3]);
      else if (lastExplicitYear > seasonStartYear) year = lastExplicitYear;
      else year = mon >= 7 ? seasonStartYear : seasonStartYear + 1;
      date = `${year}-${String(mon).padStart(2, "0")}-${String(Number(dm[2])).padStart(2, "0")}`;
      continue;
    }
    const mm = MATCH_RE.exec(line);
    if (!mm || !date) continue;
    const rest = mm[5]!.trim();
    let hs: number, as: number, status: ResultStatus;
    let p: RegExpExecArray | null;
    if ((p = PEN_RE.exec(rest))) {
      const [ph, pa] = [Number(p[1]), Number(p[2])];
      [hs, as] = [Number(p[3]), Number(p[4])];
      status = ph > pa ? "final_pens_home" : "final_pens_away";
    } else if ((p = AET_RE.exec(rest))) {
      [hs, as] = [Number(p[1]), Number(p[2])];
      status = "final_aet";
    } else if ((p = FT_RE.exec(rest))) {
      [hs, as] = [Number(p[1]), Number(p[2])];
      status = "final";
    } else continue; // unplayed / unknown
    out.push({ date, home: mm[1]!.trim(), homeCountry: mm[2]!, away: mm[3]!.trim(), awayCountry: mm[4]!, homeScore: hs, awayScore: as, status });
  }
  return out;
}

export const FIVE_COUNTRIES = new Set(["ENG", "ESP", "GER", "ITA", "FRA"]);
