import type { ResultStatus } from "../../domain/types.ts";
import { getJson, type SourceAdapter, type SourceReport } from "../types.ts";

/**
 * football-data.org v4 (open results API, free tier token from env FOOTBALL_DATA_ORG_TOKEN).
 * Payload shape per the public v4 documentation (N-017).
 */
interface FdoMatch {
  id: number;
  utcDate: string;
  status: string;
  competition?: { code: string };
  homeTeam: { name: string; shortName?: string };
  awayTeam: { name: string; shortName?: string };
  score: {
    winner?: "HOME_TEAM" | "AWAY_TEAM" | "DRAW" | null;
    duration?: "REGULAR" | "EXTRA_TIME" | "PENALTY_SHOOTOUT";
    fullTime: { home: number | null; away: number | null };
    regularTime?: { home: number | null; away: number | null };
    extraTime?: { home: number | null; away: number | null };
    penalties?: { home: number | null; away: number | null };
  };
}

export const FDO_COMPS: Record<string, string> = { PL: "EPL", PD: "LALIGA", BL1: "BUND", SA: "SERIEA", FL1: "LIGUE1", CL: "UCL" };

export class FootballDataOrgAdapter implements SourceAdapter {
  readonly source = "football-data.org";
  readonly sport = "fb" as const;
  constructor(private token = process.env.FOOTBALL_DATA_ORG_TOKEN ?? "") {}

  static status(m: FdoMatch): { status: ResultStatus; hs: number | null; as: number | null } | null {
    const s = m.score;
    switch (m.status) {
      case "FINISHED": {
        if (s.duration === "PENALTY_SHOOTOUT") {
          // fullTime includes the shoot-out in v4; the match score is regular + extra time
          const hs = (s.regularTime?.home ?? 0) + (s.extraTime?.home ?? 0);
          const as = (s.regularTime?.away ?? 0) + (s.extraTime?.away ?? 0);
          const ph = s.penalties?.home ?? 0;
          const pa = s.penalties?.away ?? 0;
          if (ph === pa) return null;
          return { status: ph > pa ? "final_pens_home" : "final_pens_away", hs, as };
        }
        return { status: s.duration === "EXTRA_TIME" ? "final_aet" : "final", hs: s.fullTime.home, as: s.fullTime.away };
      }
      case "AWARDED":
        return { status: "awarded", hs: s.fullTime.home, as: s.fullTime.away };
      case "POSTPONED":
        return { status: "postponed", hs: null, as: null };
      case "SUSPENDED":
      case "CANCELLED":
        return { status: "abandoned", hs: null, as: null };
      default:
        return null;
    }
  }

  parse(payload: unknown, comp?: string): SourceReport[] {
    const ms = ((payload as { matches?: FdoMatch[] }).matches ?? []) as FdoMatch[];
    const out: SourceReport[] = [];
    for (const m of ms) {
      const st = FootballDataOrgAdapter.status(m);
      const c = comp ?? FDO_COMPS[m.competition?.code ?? ""];
      if (!st || !c) continue;
      out.push({
        source: this.source,
        sport: "fb",
        comp: c,
        homeName: m.homeTeam.name,
        awayName: m.awayTeam.name,
        kickoff: new Date(m.utcDate),
        homeScore: st.hs,
        awayScore: st.as,
        status: st.status,
        sourceEventId: String(m.id),
      });
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    if (!this.token) throw new Error("FOOTBALL_DATA_ORG_TOKEN not set (fill it in .env yourself)");
    const next = new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
    const url = `https://api.football-data.org/v4/matches?dateFrom=${date}&dateTo=${next}&competitions=${Object.keys(FDO_COMPS).join(",")}`;
    return this.parse(await getJson(url, fetcher, { "X-Auth-Token": this.token }));
  }
}
