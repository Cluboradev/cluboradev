import type { ResultStatus } from "../../domain/types.ts";
import { getJson, cachedDownload, espnStarted, type ScheduleEntry, type ScheduleSource, type SourceAdapter, type SourceReport } from "../types.ts";
import { tennisStatus } from "../../history/sports.ts";
import { readXlsx, excelDate } from "../common/xlsx.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * results-ingest-ten: ESPN tennis scoreboard, TheSportsDB tennis, tennis-data.co.uk results file.
 * Reports name players as "<tour>|<display name>" so the directory can resolve them (N-036).
 * Scores are sets won; retirements carry the side that advanced; walkovers are reported so the
 * quorum can record them, and the rating rule ignores them (B§3).
 */
interface EspnLine { value?: number; winner?: boolean }
interface EspnTennisComp {
  id: string;
  date: string;
  status: { type: { name: string; state?: string; completed?: boolean } };
  competitors: { homeAway: string; order?: number; winner?: boolean; athlete?: { displayName: string }; linescores?: EspnLine[] }[];
}

export function setsWon(lines: EspnLine[] = [], opp: EspnLine[] = []): number {
  let n = 0;
  lines.forEach((l, i) => {
    if (l.winner === true) n++;
    else if (l.winner === undefined) {
      const a = l.value ?? 0;
      const b = opp[i]?.value ?? 0;
      if (a >= 6 && (a - b >= 2 || a === 7)) n++; // completed set without flags
    }
  });
  return n;
}

export class EspnTennisAdapter implements SourceAdapter, ScheduleSource {
  readonly source = "espn";
  readonly sport = "ten" as const;

  /** Every singles match of the day, any status, for the fixtures calendar (N-088). */
  schedule(payload: unknown): ScheduleEntry[] {
    const out: ScheduleEntry[] = [];
    for (const ev of ((payload as { events?: any[] }).events ?? [])) {
      for (const g of ev.groupings ?? []) {
        const name: string = g.grouping?.displayName ?? "";
        if (!/Singles/i.test(name)) continue;
        const tour = /Women/i.test(name) ? "wta" : "atp";
        for (const c of (g.competitions ?? []) as EspnTennisComp[]) {
          const [p1, p2] = [...c.competitors].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          if (!p1?.athlete || !p2?.athlete) continue;
          out.push({ sport: "ten", comp: `${tour}-${(ev.surface ?? "hard").toLowerCase()}`, homeName: `${tour}|${p1.athlete.displayName}`, awayName: `${tour}|${p2.athlete.displayName}`, kickoff: new Date(c.date), sourceEventId: c.id, started: espnStarted(c.status?.type) });
        }
      }
    }
    return out;
  }

  async fetchSchedule(date: string, fetcher: typeof fetch = fetch): Promise<ScheduleEntry[]> {
    const ymd = date.replaceAll("-", "");
    const out: ScheduleEntry[] = [];
    for (const tour of ["atp", "wta"]) out.push(...this.schedule(await getJson(`https://site.api.espn.com/apis/site/v2/sports/tennis/${tour}/scoreboard?dates=${ymd}`, fetcher)));
    return out;
  }

  parse(payload: unknown): SourceReport[] {
    const out: SourceReport[] = [];
    for (const ev of ((payload as { events?: any[] }).events ?? [])) {
      for (const g of ev.groupings ?? []) {
        const name: string = g.grouping?.displayName ?? "";
        if (!/Singles/i.test(name)) continue;
        const tour = /Women/i.test(name) ? "wta" : "atp";
        for (const c of (g.competitions ?? []) as EspnTennisComp[]) {
          const [p1, p2] = [...c.competitors].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          if (!p1 || !p2 || !p1.athlete || !p2.athlete) continue;
          const st = c.status.type.name;
          const s1 = setsWon(p1.linescores, p2.linescores);
          const s2 = setsWon(p2.linescores, p1.linescores);
          let status: ResultStatus;
          if (st === "STATUS_FINAL") status = "final";
          else if (st === "STATUS_RETIRED") status = p1.winner ? "retired_home" : "retired_away";
          else if (st === "STATUS_WALKOVER") status = "walkover";
          else continue;
          out.push({
            source: this.source,
            sport: "ten",
            comp: `${tour}-${(ev.surface ?? "hard").toLowerCase()}`,
            homeName: `${tour}|${p1.athlete.displayName}`,
            awayName: `${tour}|${p2.athlete.displayName}`,
            kickoff: new Date(c.date),
            homeScore: status === "walkover" ? null : s1,
            awayScore: status === "walkover" ? null : s2,
            status,
            sourceEventId: c.id,
          });
        }
      }
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const ymd = date.replaceAll("-", "");
    const out: SourceReport[] = [];
    for (const tour of ["atp", "wta"]) out.push(...this.parse(await getJson(`https://site.api.espn.com/apis/site/v2/sports/tennis/${tour}/scoreboard?dates=${ymd}`, fetcher)));
    return out;
  }
}

/** tennis-data.co.uk yearly results file rows (same columns as the seeding extract). */
export class TennisDataAdapter implements SourceAdapter {
  readonly source = "tennis-data";
  readonly sport = "ten" as const;

  parse(payload: unknown, comp = "atp"): SourceReport[] {
    const tour = comp.startsWith("wta") ? "wta" : "atp";
    const out: SourceReport[] = [];
    for (const r of payload as Record<string, string>[]) {
      const st = tennisStatus(r.comment ?? "");
      if (!st || !r.winner || !r.loser) continue;
      const status: ResultStatus = st === "final" ? "final" : st === "walkover" ? "walkover" : "retired_home";
      out.push({
        source: this.source,
        sport: "ten",
        comp: `${tour}-${(r.surface || "hard").toLowerCase()}`,
        homeName: `${tour}|${r.winner}`,
        awayName: `${tour}|${r.loser}`,
        kickoff: new Date(`${r.date}T12:00:00Z`),
        homeScore: status === "walkover" ? null : Number(r.wsets || 0),
        awayScore: status === "walkover" ? null : Number(r.lsets || 0),
        status,
      });
    }
    return out;
  }

  /** rows of a downloaded yearly file, in the seeding-extract column names */
  static rows(xlsxPath: string): Record<string, string>[] {
    const rows = readXlsx(xlsxPath);
    const h = rows[0] ?? [];
    const ix = (c: string) => h.indexOf(c);
    return rows.slice(1).map((r) => ({
      date: excelDate(r[ix("Date")] ?? ""),
      surface: r[ix("Surface")] ?? "",
      winner: (r[ix("Winner")] ?? "").trim(),
      loser: (r[ix("Loser")] ?? "").trim(),
      wsets: r[ix("Wsets")] ?? "",
      lsets: r[ix("Lsets")] ?? "",
      comment: r[ix("Comment")] ?? "",
    }));
  }

  /** The yearly files are refreshed weekly, so this source usually confirms late (N-036). */
  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const y = date.slice(0, 4);
    const out: SourceReport[] = [];
    for (const [tour, dir] of [["atp", y], ["wta", `${y}w`]] as const) {
      let body: ArrayBuffer;
      try {
        body = await cachedDownload(`http://www.tennis-data.co.uk/hrjk-85HytOjkhth76j_ygh4jf7/${dir}/${y}.xlsx`, fetcher);
      } catch {
        continue; // the year's workbook is not up yet
      }
      const p = join(tmpdir(), `clubora-tennis-${tour}-${y}.xlsx`);
      await Bun.write(p, body);
      out.push(...this.parse(TennisDataAdapter.rows(p).filter((r) => r.date === date), tour));
    }
    return out;
  }
}

/**
 * TheSportsDB tennis: events carry no player fields or scores, only the event name
 * ("Masters Cup Zverev vs Jodar") and a result text ("Zverev beat Jodar 2-0"). Players are
 * surnames, resolved per tour by the directory when unique (N-080). Needs the paid key for full
 * coverage (the free key returns 3 events per query).
 */
export function parseTsdbTennisResult(text: string): { winner: string; loser: string; ws: number; ls: number; retired: boolean } | null {
  const m = /^\s*(.+?)\s+beat\s+(.+?)\s+(\d)-(\d)/m.exec(text ?? "");
  if (!m) return null;
  return { winner: m[1]!.trim(), loser: m[2]!.trim(), ws: Number(m[3]), ls: Number(m[4]), retired: /\bret/i.test(text) };
}

export class TsdbTennisAdapter implements SourceAdapter {
  readonly source = "thesportsdb";
  readonly sport = "ten" as const;
  constructor(private key = process.env.THESPORTSDB_KEY || "123", private leagues: Record<string, string> = { atp: "4464", wta: "4517" }) {}

  parse(payload: unknown, tour: string): SourceReport[] {
    const out: SourceReport[] = [];
    for (const e of ((payload as { events?: any[] }).events ?? [])) {
      if (/walkover|w\/o/i.test(e.strResult ?? "")) continue; // walkovers are ignored (B§3)
      const r = parseTsdbTennisResult(e.strResult ?? "");
      if (!r) continue;
      out.push({
        source: this.source,
        sport: "ten",
        comp: `${tour}-hard`,
        homeName: `${tour}|${r.winner}`,
        awayName: `${tour}|${r.loser}`,
        kickoff: new Date(e.strTimestamp ? `${String(e.strTimestamp).replace(/Z?$/, "")}Z` : `${e.dateEvent}T12:00:00Z`),
        homeScore: r.ws,
        awayScore: r.ls,
        status: r.retired ? "retired_home" : "final",
        sourceEventId: String(e.idEvent),
      });
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const out: SourceReport[] = [];
    for (const [tour, id] of Object.entries(this.leagues))
      out.push(...this.parse(await getJson(`https://www.thesportsdb.com/api/v1/json/${this.key}/eventsday.php?d=${date}&l=${id}`, fetcher), tour));
    return out;
  }
}

export function tennisSources(): SourceAdapter[] {
  return [new EspnTennisAdapter(), new TsdbTennisAdapter(), new TennisDataAdapter()];
}
export const TEN_SOURCES = ["espn", "thesportsdb", "tennis-data"] as const;
