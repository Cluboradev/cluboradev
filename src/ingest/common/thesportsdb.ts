import type { Sport } from "../../spec/params.ts";
import type { ResultStatus } from "../../domain/types.ts";
import { getJson, type SourceAdapter, type SourceReport } from "../types.ts";

/**
 * TheSportsDB v1 (open results API; key from env THESPORTSDB_KEY, public test key "123").
 * Shared by every sport; league ids differ.
 */
interface TsdbEvent {
  idEvent: string;
  strTimestamp?: string | null;
  dateEvent: string;
  strTime?: string | null;
  strHomeTeam: string;
  strAwayTeam: string;
  intHomeScore: string | null;
  intAwayScore: string | null;
  intHomeScoreExtra?: string | null; // shoot-out / super over, where given
  intAwayScoreExtra?: string | null;
  strStatus: string | null;
  strPostponed?: string | null;
  strResult?: string | null;
}

export function tsdbStatus(e: TsdbEvent): ResultStatus | null {
  if (e.strPostponed === "yes") return "postponed";
  switch ((e.strStatus ?? "").toUpperCase()) {
    case "FT":
    case "MATCH FINISHED":
    case "FINISHED":
      return "final";
    case "AET":
    case "AOT":
    case "OT":
      return "final_aet";
    case "PEN":
    case "AP": {
      const h = Number(e.intHomeScoreExtra ?? NaN);
      const a = Number(e.intAwayScoreExtra ?? NaN);
      if (!Number.isFinite(h) || !Number.isFinite(a) || h === a) return null; // winner unknown: no report
      return h > a ? "final_pens_home" : "final_pens_away";
    }
    case "PST":
    case "POSTPONED":
      return "postponed";
    case "ABD":
    case "ABANDONED":
    case "CANC":
    case "CANCELLED":
    case "SUSP":
      return "abandoned";
    case "AWD":
    case "WO":
      return "awarded";
    default:
      return null;
  }
}

export class TheSportsDbAdapter implements SourceAdapter {
  readonly source = "thesportsdb";
  constructor(
    readonly sport: Sport,
    private leagues: Record<string, string>, // comp → TheSportsDB league id
    private key = process.env.THESPORTSDB_KEY || "123",
    private statusMap: (e: TsdbEvent) => ResultStatus | null = tsdbStatus,
  ) {}

  parse(payload: unknown, comp: string): SourceReport[] {
    const events = ((payload as { events?: TsdbEvent[] | null }).events ?? []) as TsdbEvent[];
    const out: SourceReport[] = [];
    for (const e of events) {
      const status = this.statusMap(e);
      if (!status) continue;
      const played = status.startsWith("final") || status === "awarded";
      const ts = e.strTimestamp ? `${e.strTimestamp.replace(/Z?$/, "")}Z` : `${e.dateEvent}T${e.strTime ?? "00:00:00"}Z`;
      out.push({
        source: this.source,
        sport: this.sport,
        comp,
        homeName: e.strHomeTeam,
        awayName: e.strAwayTeam,
        kickoff: new Date(ts),
        homeScore: played && e.intHomeScore != null ? Number(e.intHomeScore) : null,
        awayScore: played && e.intAwayScore != null ? Number(e.intAwayScore) : null,
        status,
        sourceEventId: e.idEvent,
      });
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const out: SourceReport[] = [];
    for (const [comp, id] of Object.entries(this.leagues)) {
      const j = await getJson(`https://www.thesportsdb.com/api/v1/json/${this.key}/eventsday.php?d=${date}&l=${id}`, fetcher);
      out.push(...this.parse(j, comp));
    }
    return out;
  }
}
