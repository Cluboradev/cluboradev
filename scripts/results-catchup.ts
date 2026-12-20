/**
 * One results catch-up pass now, for every sport (src/services/catchup.ts): reads again the days of
 * games of the last 7 days that never got a result (an outage of the worker). Reads public sources and
 * writes reports to the database; the running worker then applies each result after its confirm window.
 * No key is used and nothing is sent on chain.
 *   bun --env-file=.env --env-file=.env.46630 scripts/results-catchup.ts
 */
import { buildRuntime, ADAPTERS, budgetedCricketSources } from "../src/services/worker.ts";
import { catchUpSport } from "../src/services/catchup.ts";
import type { Sport } from "../src/spec/params.ts";

const rt = await buildRuntime();
try {
  for (const sport of ["fb", "nba", "nfl", "ten", "cri"] as Sport[]) {
    const r = await catchUpSport(rt, sport, sport === "cri" ? budgetedCricketSources(rt.db) : ADAPTERS[sport]());
    if (!r) console.log(`${sport}: nothing missed`);
    else console.log(`${sport}: read ${r.dates.join(", ")}: ${r.reports} reports, ${r.observed} new, ${r.unmatched.length} unmatched${r.errors.length ? `, errors: ${r.errors.map((e) => `${e.source} ${e.error.slice(0, 60)}`).join("; ")}` : ""}`);
  }
} finally {
  await rt.close();
}
