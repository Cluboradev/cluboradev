/**
 * Cricket seeding data (B§4 "Seeding"): extracts one summary row per match from Cricsheet JSON
 * (ODC-BY). Only the final outcome and innings totals are kept: no ball-by-ball data is stored
 * (B§3 "final scores only, no play-by-play").
 * Usage: bun scripts/prep-cricket.ts <cricsheetJsonDir> <out.csv> <fromDate> [teamsCsv]
 */
import { readdirSync, readFileSync } from "node:fs";
const [dir, out, from, teamsArg] = process.argv.slice(2) as [string, string, string, string?];
const teams = teamsArg ? new Set(teamsArg.split(",")) : null;
const rows = ["date,format,team1,team2,city,venue,winner,by_runs,by_wickets,by_innings,result,eliminator,method,runs1,runs2"];
const q = (s: unknown) => (s == null ? "" : `"${String(s).replaceAll('"', "'")}"`);
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
  const j = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
  const i = j.info;
  if (i.gender !== "male") continue;
  const date = i.dates[0] as string;
  if (date < from) continue;
  const [t1, t2] = i.teams as [string, string];
  if (teams && (!teams.has(t1) || !teams.has(t2))) continue;
  const runs: Record<string, number> = { [t1]: 0, [t2]: 0 };
  for (const inn of j.innings ?? []) {
    if (inn.super_over) continue;
    for (const ov of inn.overs ?? []) for (const d of ov.deliveries ?? []) runs[inn.team] = (runs[inn.team] ?? 0) + (d.runs?.total ?? 0);
  }
  const o = i.outcome ?? {};
  rows.push([date, i.match_type, q(t1), q(t2), q(i.city), q(i.venue), q(o.winner), o.by?.runs ?? "", o.by?.wickets ?? "", o.by?.innings ?? "", o.result ?? "", q(o.eliminator), q(o.method), runs[t1], runs[t2]].join(","));
}
await Bun.write(out, rows.join("\n") + "\n");
console.log(out, rows.length - 1);
