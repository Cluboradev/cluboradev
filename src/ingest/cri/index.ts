import type { ResultStatus } from "../../domain/types.ts";
import { getJson, cachedDownload, type ScheduleEntry, type ScheduleSource, type SourceAdapter, type SourceReport, espnStarted } from "../types.ts";
import { tmpdir } from "node:os";

/**
 * results-ingest-cri: Cricsheet (open results data, verified format), ESPN cricket scoreboard
 * (result text parsed), TheSportsDB (league ids from config). Only the official result and the
 * margin are read; ball-by-ball data is never stored (B§3). See N-037 for verification status.
 *
 * Reports are oriented as the source lists the teams; the matcher flips orientation to the
 * calendar fixture (N-036). Statuses use "home" = first listed team.
 */

/** Official result text → status, e.g. "India won by 5 wickets", "Mumbai Indians won by 12 runs". */
export function statusFromResultText(text: string, first: string, second: string, firstAbbr?: string, secondAbbr?: string): ResultStatus | null {
  const side = (n: string) => sideOf(n, first, second) ?? (firstAbbr && n.trim().toLowerCase() === firstAbbr.toLowerCase() ? "home" : secondAbbr && n.trim().toLowerCase() === secondAbbr.toLowerCase() ? "away" : null);
  const t = text.trim();
  if (/no result|abandoned/i.test(t)) return "no_result";
  if (/match drawn|\bdrawn\b/i.test(t)) return "final_draw";
  let m: RegExpExecArray | null;
  if ((m = /tied.*\((.+?) won .*(?:super over|eliminator)\)/i.exec(t)) || (m = /^(.+?) won (?:the )?(?:super over|one-over eliminator)/i.exec(t))) {
    const sd = side(m[1]!);
    return sd ? (sd === "home" ? "final_so_home" : "final_so_away") : null;
  }
  if (/match tied/i.test(t)) return "final_tie";
  if ((m = /^(.+?) won by (?:an innings and )?(\d+) (runs?|wkts?|wickets?)/i.exec(t))) {
    const sd = side(m[1]!);
    if (!sd) return null;
    const kind = /^r/i.test(m[3]!) ? "runs" : "wkts";
    return `final_${sd}_${kind}:${Number(m[2])}` as ResultStatus;
  }
  return null;
}

function sideOf(name: string, first: string, second: string): "home" | "away" | null {
  const n = name.trim().toLowerCase();
  if (n === first.toLowerCase()) return "home";
  if (n === second.toLowerCase()) return "away";
  return null;
}

/** Cricsheet match JSON → report (one match). */
export function cricsheetReport(j: any): SourceReport | null {
  const i = j.info;
  if (!i || i.gender !== "male") return null;
  const [t1, t2] = i.teams as [string, string];
  const o = i.outcome ?? {};
  let status: ResultStatus;
  if (o.result === "no result") status = "no_result";
  else if (o.result === "draw") status = "final_draw";
  else if (o.result === "tie") status = o.eliminator ? (o.eliminator === t1 ? "final_so_home" : "final_so_away") : "final_tie";
  else if (o.winner) {
    const side = o.winner === t1 ? "home" : "away";
    status = o.by?.runs != null ? (`final_${side}_runs:${o.by.runs}` as ResultStatus) : o.by?.wickets != null ? (`final_${side}_wkts:${o.by.wickets}` as ResultStatus) : "awarded";
  } else return null;
  const runs: Record<string, number> = { [t1]: 0, [t2]: 0 };
  for (const inn of j.innings ?? []) if (!inn.super_over) for (const ov of inn.overs ?? []) for (const d of ov.deliveries ?? []) runs[inn.team] = (runs[inn.team] ?? 0) + (d.runs?.total ?? 0);
  const awarded = status === "awarded";
  const comp = i.event?.name === "Indian Premier League" ? "ipl" : `intl-${i.match_type === "T20" ? "t20" : i.match_type === "ODI" ? "odi" : "test"}`;
  return {
    source: "cricsheet",
    sport: "cri",
    comp,
    homeName: t1,
    awayName: t2,
    kickoff: new Date(`${i.dates[0]}T12:00:00Z`),
    homeScore: status === "no_result" ? null : awarded ? (o.winner === t1 ? 1 : 0) : runs[t1]!,
    awayScore: status === "no_result" ? null : awarded ? (o.winner === t2 ? 1 : 0) : runs[t2]!,
    status,
  };
}

export class CricsheetAdapter implements SourceAdapter {
  readonly source = "cricsheet";
  readonly sport = "cri" as const;
  parse(payload: unknown): SourceReport[] {
    return (payload as any[]).map(cricsheetReport).filter((r): r is SourceReport => r !== null);
  }
  /** Cricsheet's "recently added" archive; read and reduced to outcomes in memory. */
  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    const body = await cachedDownload("https://cricsheet.org/downloads/recently_added_7_json.zip", fetcher);
    const zip = `${tmpdir()}/clubora-cricsheet-${date}.zip`;
    await Bun.write(zip, body);
    const list = Bun.spawnSync(["unzip", "-Z1", zip]).stdout.toString().split("\n").filter((f) => f.endsWith(".json"));
    const out: SourceReport[] = [];
    for (const f of list) {
      const j = JSON.parse(Bun.spawnSync(["unzip", "-p", zip, f]).stdout.toString());
      if (j.info?.dates?.[0] !== date) continue;
      const r = cricsheetReport(j);
      if (r) out.push(r);
    }
    return out;
  }
}

/**
 * Ladder competition of an ESPN cricket event, from ESPN's match class: men's T20I / ODI / Test
 * internationals and the IPL. Anything else (women's, A-team, youth, first-class, warm-up "Other
 * match") is not on the ladder and gets no fixture (N-088).
 */
export function espnCricketComp(league: string | undefined, classCard: string | undefined): string | null {
  if (/^Indian Premier League/i.test(league ?? "")) return "ipl";
  switch (classCard) {
    case "T20I":
      return "intl-t20";
    case "ODI":
      return "intl-odi";
    case "Test":
      return "intl-test";
    default:
      return null;
  }
}

/**
 * ESPN cricket: the cross-league scoreboard for a date (every series, so internationals need no
 * per-series id), official result in `fullStatus.longSummary` ("South Africa won by 3 wickets
 * (with 12 balls remaining)"). Verified against real IPL and international results (N-037).
 */
export class EspnCricketAdapter implements SourceAdapter, ScheduleSource {
  readonly source = "espn";
  readonly sport = "cri" as const;

  /** Every match of the day across series, any state, for the fixtures calendar (N-088). */
  schedule(payload: unknown): ScheduleEntry[] {
    const out: ScheduleEntry[] = [];
    for (const lg of ((payload as any).sports?.[0]?.leagues ?? [])) {
      for (const e of lg.events ?? []) {
        const [a, b] = e.competitors ?? [];
        if (!a || !b) continue;
        const home = a.homeAway === "away" ? b : a;
        const away = home === a ? b : a;
        const comp = espnCricketComp(lg.name, e.class?.generalClassCard);
        if (!comp) continue; // women's, A-team, youth, first-class, warm-up: not on the ladder
        out.push({ sport: "cri", comp, homeName: home.displayName, awayName: away.displayName, kickoff: new Date(e.date), sourceEventId: String(e.id), started: espnStarted(e.fullStatus?.type ?? { state: e.status }) });
      }
    }
    return out;
  }

  async fetchSchedule(date: string, fetcher: typeof fetch = fetch): Promise<ScheduleEntry[]> {
    return this.schedule(await getJson(`https://site.web.api.espn.com/apis/v2/scoreboard/header?sport=cricket&dates=${date.replaceAll("-", "")}`, fetcher));
  }

  parse(payload: unknown): SourceReport[] {
    const out: SourceReport[] = [];
    for (const lg of ((payload as any).sports?.[0]?.leagues ?? [])) {
      for (const e of lg.events ?? []) {
        const st = e.fullStatus;
        if (st?.type?.state !== "post") continue;
        const [a, b] = e.competitors ?? [];
        if (!a || !b) continue;
        const home = a.homeAway === "away" ? b : a;
        const away = home === a ? b : a;
        const text: string = st.longSummary ?? st.summary ?? "";
        const status = statusFromResultText(text, home.displayName, away.displayName, home.abbreviation, away.abbreviation);
        if (!status) continue;
        // "274/7 (48/50 ov, target 272)" or Test form "250 & 180/4": total runs over innings
        const runs = (x: any) => {
          if (!x.score) return null;
          const parts = String(x.score).replace(/\(.*?\)/g, "").split("&").map((p) => parseInt(p.trim(), 10)).filter((n) => Number.isFinite(n));
          return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
        };
        const t = (e.eventType ?? e.class?.eventType ?? "").toUpperCase();
        // ladder matches only (N-088); a payload without the class keeps the event-type reading
        const comp = e.class?.generalClassCard ? espnCricketComp(lg.name, e.class.generalClassCard) : /Indian Premier League/i.test(lg.name ?? "") ? "ipl" : t === "TEST" ? "intl-test" : t === "ODI" ? "intl-odi" : "intl-t20";
        if (!comp) continue;
        out.push({ source: this.source, sport: "cri", comp, homeName: home.displayName, awayName: away.displayName, kickoff: new Date(e.date), homeScore: status === "no_result" ? null : runs(home), awayScore: status === "no_result" ? null : runs(away), status, sourceEventId: String(e.id) });
      }
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    return this.parse(await getJson(`https://site.web.api.espn.com/apis/v2/scoreboard/header?sport=cricket&dates=${date.replaceAll("-", "")}`, fetcher));
  }
}

/**
 * Innings → team. CricketData labels an innings "<team> Inning N", but sometimes lists both teams
 * ("South Africa,Bangladesh Inning 1"). A label naming one team goes to that team; an ambiguous
 * one goes to the other team, alternating batting order (N-081).
 */
export function inningsTotals(teams: [string, string], score: { r?: number; inning?: string }[]): [number | null, number | null] {
  const norm = (x: string) => x.trim().toLowerCase();
  const owner: (0 | 1 | null)[] = score.map((x) => {
    const label = norm(String(x.inning ?? "").replace(/\s+inning\s+\d+\s*$/i, ""));
    if (label.includes(",")) return null;
    return label === norm(teams[0]) ? 0 : label === norm(teams[1]) ? 1 : null;
  });
  for (let i = 0; i < owner.length; i++) {
    if (owner[i] != null) continue;
    const prev = owner[i - 1];
    const next = owner[i + 1];
    owner[i] = prev != null ? ((1 - prev) as 0 | 1) : next != null ? ((1 - next) as 0 | 1) : null;
  }
  const tot: [number | null, number | null] = [null, null];
  score.forEach((x, i) => {
    const o = owner[i];
    if (o == null) return;
    tot[o] = (tot[o] ?? 0) + Number(x.r ?? 0);
  });
  return tot;
}

/**
 * CricketData.org (cricapi) open results API, key from env CRICKETDATA_API_KEY. Uses
 * `currentMatches` (live and just-finished games, official result text in `status`). The plan in
 * use allows 100 calls a day, so calls are counted against a daily budget (CRICKETDATA_DAILY_CALLS,
 * default 90) and the worker polls it only when a fixture is waiting for a second report (N-081).
 */
export class CricketDataAdapter implements SourceAdapter {
  readonly source = "cricketdata";
  readonly sport = "cri" as const;
  private calls = { day: "", n: 0 };
  constructor(
    private key = process.env.CRICKETDATA_API_KEY ?? "",
    private dailyBudget = Number(process.env.CRICKETDATA_DAILY_CALLS ?? 90),
    private maxPages = 2,
  ) {}

  callsToday(now = new Date()): number {
    return this.calls.day === now.toISOString().slice(0, 10) ? this.calls.n : 0;
  }

  private spend(now = new Date()) {
    const day = now.toISOString().slice(0, 10);
    if (this.calls.day !== day) this.calls = { day, n: 0 };
    if (this.calls.n >= this.dailyBudget) throw new Error("cricketdata daily call budget reached");
    this.calls.n++;
  }

  parse(payload: unknown): SourceReport[] {
    const out: SourceReport[] = [];
    for (const m of ((payload as any).data ?? [])) {
      if (!m.matchEnded || !Array.isArray(m.teams) || m.teams.length !== 2) continue;
      const [h, a] = m.teams as [string, string];
      const status = statusFromResultText(String(m.status ?? ""), h, a);
      if (!status) continue;
      const [hr, ar] = inningsTotals([h, a], m.score ?? []);
      const t = String(m.matchType ?? "").toLowerCase();
      const comp = /indian premier league/i.test(String(m.name ?? "")) ? "ipl" : t === "test" ? "intl-test" : t === "odi" ? "intl-odi" : "intl-t20";
      out.push({ source: this.source, sport: "cri", comp, homeName: h, awayName: a, kickoff: new Date(m.dateTimeGMT ? `${m.dateTimeGMT}Z` : `${m.date}T12:00:00Z`), homeScore: status === "no_result" ? null : hr, awayScore: status === "no_result" ? null : ar, status, sourceEventId: String(m.id) });
    }
    return out;
  }

  async fetchDay(date: string, fetcher: typeof fetch = fetch): Promise<SourceReport[]> {
    if (!this.key) throw new Error("CRICKETDATA_API_KEY not set (fill it in .env yourself)");
    const out: SourceReport[] = [];
    for (let page = 0; page < this.maxPages; page++) {
      this.spend();
      const j = (await getJson(`https://api.cricapi.com/v1/currentMatches?apikey=${this.key}&offset=${page * 25}`, fetcher)) as any;
      const rows = (j.data ?? []) as any[];
      out.push(...this.parse({ data: rows.filter((m) => String(m.date ?? "") === date) }));
      if (rows.length < 25) break;
    }
    return out;
  }
}

/**
 * Three independent sources (B§3): ESPN (timely), CricketData.org (timely, key), Cricsheet
 * (open data, usually a day or two late: tie-breaker and later confirmation). TheSportsDB is not
 * used for cricket: its IPL events carry runs only, no winner method or margin (N-037).
 */
export function cricketSources(): SourceAdapter[] {
  return [new EspnCricketAdapter(), new CricketDataAdapter(), new CricsheetAdapter()];
}
export const CRI_SOURCES = ["espn", "cricketdata", "cricsheet"] as const;
