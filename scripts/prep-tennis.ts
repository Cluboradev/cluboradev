/**
 * Tennis seeding data (B§4 "Seeding") from tennis-data.co.uk yearly files: results only
 * (players, surface, sets won, completion, ranks for the coverage list). Odds columns dropped.
 * Usage: bun scripts/prep-tennis.ts <dirWithXlsx> <outDir>   (files named atp_YYYY.xlsx / wta_YYYY.xlsx)
 */
import { readdirSync } from "node:fs";
import { readXlsx, excelDate } from "../src/ingest/common/xlsx.ts";
const [dir, out] = process.argv.slice(2) as [string, string];
const q = (s: string) => (/[",]/.test(s) ? `"${s.replaceAll('"', "'")}"` : s);
for (const f of readdirSync(dir).filter((x) => /^(atp|wta)_\d{4}\.xlsx$/.test(x)).sort()) {
  const rows = readXlsx(`${dir}/${f}`);
  const h = rows[0]!;
  const ix = (c: string) => h.indexOf(c);
  const cols = ["Date", "Tournament", "Surface", "Round", "Best of", "Winner", "Loser", "WRank", "LRank", "Wsets", "Lsets", "Comment"];
  const out_ = ["date,tournament,surface,round,best_of,winner,loser,wrank,lrank,wsets,lsets,comment"];
  for (const r of rows.slice(1)) {
    if (!r[ix("Winner")]) continue;
    out_.push(cols.map((c) => (c === "Date" ? excelDate(r[ix(c)] ?? "") : q((r[ix(c)] ?? "").trim()))).join(","));
  }
  await Bun.write(`${out}/${f.replace(".xlsx", ".csv")}`, out_.join("\n") + "\n");
  console.log(f, out_.length - 1);
}
