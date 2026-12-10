/**
 * Daily soak report (M5): `bun scripts/soak-report.ts [--days 14] [--out soak/]`.
 * Writes soak/<date>.json for the last day and prints the running 14-day verdict.
 */
import { mkdirSync } from "node:fs";
import { connect } from "../src/db/client.ts";
import { soakReport } from "../src/soak/monitor.ts";
import { SOAK } from "../src/spec/params.ts";

const arg = (k: string, d: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1]! : d);
const days = Number(arg("--days", String(SOAK.days)));
const out = arg("--out", "soak");
const { sql, db } = connect();
const to = new Date();
const daily = await soakReport(db, new Date(to.getTime() - 86_400_000), to);
const window = await soakReport(db, new Date(to.getTime() - days * 86_400_000), to);
await sql.end();
mkdirSync(out, { recursive: true });
await Bun.write(`${out}/${to.toISOString().slice(0, 10)}.json`, JSON.stringify({ daily, window }, null, 2));
console.log(JSON.stringify({ day: to.toISOString().slice(0, 10), window: { days, ...window.pass, wrongUpdates: window.wrongUpdates.total, maxLatencyMin: +(window.latency.maxMs / 60000).toFixed(1), hcGaps: window.hcCadence.gapsOver6s, holds: window.holds } }, null, 2));
