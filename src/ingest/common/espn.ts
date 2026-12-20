import type { Sport } from "../../spec/params.ts";
import type { ResultStatus } from "../../domain/types.ts";
import { getJson, type ScheduleEntry, type ScheduleSource, type SourceAdapter, type SourceReport, espnStarted } from "../types.ts";

/**
 * ESPN public scoreboard JSON (broadcaster score page, B§3 "major broadcaster score pages").
 * Shared by every sport; the league paths differ. Final scores only.
 */
export interface EspnCompetitor {
  homeAway: "home" | "away";
  team: { id: string; displayName: string; abbreviation?: string };
  score?: string;
  shootoutScore?: number;
  winner?: boolean;
}
interface EspnEvent {
  id: string;
  date: string;
  season?: { type?: number };
  competitions: { status: { type: { name: string; completed?: boolean; state?: string }; period?: number }; competitors: EspnCompetitor[] }[];
}

export type EspnStatusMap = (name: string, home: EspnCompetitor, away: EspnCompetitor, period?: number) => ResultStatus | null;

/** NFL / NBA: overtime is a final with period > 4 (or STATUS_FINAL_OT); OT counts normally (B§3). */
export const espnUsStatus: EspnStatusMap = (name, h, a, period) => {
  if (name === "STATUS_FINAL" && (period ?? 4) > 4) return "final_aet";
  return espnStatus(name, h, a);
};

export function espnStatus(name: string, home: EspnCompetitor, away: EspnCompetitor): ResultStatus | null {
  switch (name) {
    case "STATUS_FULL_TIME":
    case "STATUS_FINAL":
      return "final";
    case "STATUS_FINAL_AET":
    case "STATUS_FINAL_OT":
      return "final_aet";
    case "STATUS_FINAL_PEN": {
      const h = home.shootoutScore ?? 0;
      const a = away.shootoutScore ?? 0;
      if (h === a) return null;
      return h > a ? "final_pens_home" : "final_pens_away";
    }
    case "STATUS_POSTPONED":
      return "postponed";
    case "STATUS_ABANDONED":
    case "STATUS_CANCELED":
    case "STATUS_SUSPENDED":
      return "abandoned";
    case "STATUS_FORFEIT":
    case "STATUS_AWARDED":
      return "awarded";
    default:
      return null; // scheduled / in progress: not a final report
  }
}

export class EspnAdapter implements SourceAdapter, ScheduleSource {
  readonly source = "espn";
  constructor(
    readonly sport: Sport,
    private leagues: Record<string, string>, // comp → ESPN path, e.g. EPL → soccer/eng.1
    private statusMap: EspnStatusMap = espnStatus,
  ) {}

  parse(payload: unknown, comp: string): SourceReport[] {
    const events = ((payload as { events?: EspnEvent[] }).events ?? []) as EspnEvent[];
    const out: SourceReport[] = [];
    for (const e of events) {
      const c = e.competitions?.[0];
      if (!c) continue;
      const home = c.competitors.find((x) => x.homeAway === "home");
      const away = c.competitors.find((x) => x.homeAway === "away");
      if (!home || !away) continue;
      const status = this.statusMap(c.status.type.name, home, away, c.status.period);
      if (!status) continue;
      const played = status.startsWith("final") || status === "awarded";
      out.push({
        source: this.source,
        sport: this.sport,
        comp,
        homeName: home.team.displayName,
        awayName: away.team.displayName,
        kickoff: new Date(e.date),
        homeScore: played && home.score != null ? Number(home.score) : null,
        awayScore: played && away.score != null ? Number(away.score) : null,
        status,
        sourceEventId: e.id,
      });
    }
    return out;
  }

  /**
   * Every event of the scoreboard, any status, for the fixtures calendar (N-088). NFL and NBA take
   * "post" for the postseason (ESPN season type 3) and "reg" otherwise, as in the seeded history.
   */
  schedule(payload: unknown, comp: string): ScheduleEntry[] {
    const out: ScheduleEntry[] = [];
    for (const e of ((payload as { events?: EspnEvent[] }).events ?? []) as EspnEvent[]) {
      const c = e.competitions?.[0];
      const home = c?.competitors.find((x) => x.homeAway === "home");
      const away = c?.competitors.find((x) => x.homeAway === "away");
      if (!home || !away) continue;
      const us = this.sport === "nfl" || this.sport === "nba";
      out.push({ sport: this.sport, comp: us ? (e.season?.type === 3 ? "post" : "reg") : comp, homeName: home.team.displayName, awayName: away.team.displayName, kickoff: new Date(e.date), sourceEventId: e.id, started: espnStarted(c?.status?.type) });
    }
    return out;
  }

  async fetchSchedule(date: string, fetcher: typeof fetch = fetch): Promise<ScheduleEntry[]> {
    const ymd = date.replaceAll("-", "");
    const out: ScheduleEntry[] = [];
    for (const [comp, path] of Object.entries(this.leagues)) out.push(...this.schedule(await getJson(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${ymd}`, fetcher), comp));
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const ymd = date.replaceAll("-", "");
    const out: SourceReport[] = [];
    for (const [comp, path] of Object.entries(this.leagues)) {
      const j = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${ymd}`, fetcher);
      out.push(...this.parse(j, comp));
    }
    return out;
  }
}
