/**
 * Read-only check that real finished matches went the whole way (B§1, B§3, B§4, B§6):
 * fixture in the calendar → source reports → 2-of-3 quorum → 10-minute confirm window → rating
 * change → Form Price → the oracle pusher's push (dry-run record, or sent and on chain with
 * --onchain, with the club's match lock, N-091). PASS or FAIL per stage. Sends nothing; needs no key.
 *
 *   bun scripts/flow-check.ts [--fixture <id>] [--hours 48] [--onchain]
 */
import { createPublicClient, http, type Address } from "viem";
import { connect } from "../src/db/client.ts";
import { parseFixtureId } from "../src/domain/fixture-id.ts";
import { RESULTS } from "../src/spec/params.ts";
import { clubOracleAbi } from "../src/chain/abi.ts";
import { onchainClubId } from "../src/markets/catalog.ts";

type Row = Record<string, any>;
const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const onchain = process.argv.includes("--onchain");
const hours = Number(arg("--hours") ?? 48);
const { sql } = connect(process.env.DATABASE_URL ?? "postgres://localhost:5432/clubora");
const pub = onchain && process.env.ELYSIUM_RPC_URL ? createPublicClient({ transport: http(process.env.ELYSIUM_RPC_URL) }) : undefined;
const oracle = process.env.ELYSIUM_ORACLE as Address | undefined;
const confirmMs = RESULTS.confirmWindowMs;

// on chain, only results applied after this deployment's first block count: earlier ones were
// never posted or locked by it
const fromBlock = process.env.ELYSIUM_FROM_BLOCK;
const since = onchain && pub && fromBlock ? new Date(Number((await pub.getBlock({ blockNumber: BigInt(fromBlock) })).timestamp) * 1000) : new Date(0);
if (since.getTime() > 0) console.log(`results applied since this deployment (${since.toISOString()})`);
const ids: string[] = arg("--fixture")
  ? [arg("--fixture")!]
  : (await sql<Row[]>`select fixture_id from results where applied_at is not null and applied_at > now() - make_interval(hours => ${hours}) and applied_at > ${since} order by applied_at desc limit 5`).map((r) => r.fixture_id);
if (!ids.length) {
  console.log(`FAIL: no result applied in the last ${hours} hours${since.getTime() > 0 ? " since this deployment" : ""} (is the worker running? see docs/TESTNET.md §4)`);
  await sql.end();
  process.exit(1);
}

let allOk = true;
const line = (ok: boolean, stage: string, detail: string) => {
  allOk &&= ok;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${stage.padEnd(22)} ${detail}`);
};
for (const id of ids) {
  const fx = parseFixtureId(id);
  console.log(`\n${id}`);
  const f = (await sql<Row[]>`select status, start_ts from fixtures where id = ${id}`)[0];
  line(!!f, "fixture", f ? `in the calendar (competition ${fx.comp}, kick-off ${new Date(f.start_ts).toISOString()}, now ${f.status})` : "not in the calendar");
  const obs = await sql<Row[]>`select distinct on (source) source, home_score, away_score, status from result_obs where fixture_id = ${id} order by source, seen_at desc`;
  line(obs.length >= 2, "source reports", `${obs.length}: ${obs.map((o) => `${o.source} ${o.home_score ?? "-"}-${o.away_score ?? "-"} ${o.status}`).join(", ")}`);
  const r = (await sql<Row[]>`select home_score, away_score, status, quorum_at, applied_at, note from results where fixture_id = ${id}`)[0];
  const agree = r ? obs.filter((o) => o.home_score === r.home_score && o.away_score === r.away_score && o.status === r.status).length : 0;
  line(!!r && agree >= 2, "2-of-3 quorum", r ? `${r.home_score ?? "-"}-${r.away_score ?? "-"} ${r.status}, ${agree} sources agree, quorum at ${new Date(r.quorum_at).toISOString()}` : "no quorum");
  if (!r?.applied_at) {
    line(false, "confirm window", "not applied yet");
    continue;
  }
  const waited = new Date(r.applied_at).getTime() - new Date(r.quorum_at).getTime();
  line(waited >= confirmMs, "confirm window", `applied ${(waited / 60_000).toFixed(1)} minutes after quorum (window ${confirmMs / 60_000})`);
  for (const club of [`${fx.sport}:${fx.home}`, `${fx.sport}:${fx.away}`]) {
    const after = (await sql<Row[]>`select rating::float r, form_price::float fp, ts from ratings where club_id = ${club} and result_id = ${id} order by ts desc limit 1`)[0];
    const before = after ? (await sql<Row[]>`select rating::float r, form_price::float fp from ratings where club_id = ${club} and ts < ${after.ts} order by ts desc limit 1`)[0] : undefined;
    if (!after) {
      line(r.note != null, `rating ${club}`, r.note ?? "no rating row");
      continue;
    }
    line(true, `rating ${club}`, `${before ? before.r.toFixed(2) : "1500 (first)"} → ${after.r.toFixed(2)}`);
    const market = (await sql<Row[]>`select active from clubs where id = ${club}`)[0]?.active === true;
    if (after.fp == null || !market) {
      console.log(`  ----  ${"Form Price".padEnd(22)} ${club} is a rated opponent, not a market: nothing is posted for it`);
      continue;
    }
    line(true, "Form Price", `${before?.fp != null ? before.fp.toFixed(2) : "-"} → ${after.fp.toFixed(2)}`);
    const push = (await sql<Row[]>`select px::float px, status, ts from pushes where venue = 'ely' and club_id = ${club} and ts >= ${r.applied_at} and status in ${sql(onchain ? ["sent"] : ["dry-run", "sent"])} order by ts asc limit 1`)[0];
    const near = push ? Math.abs(push.px / after.fp - 1) <= 0.15 + 1e-9 : false;
    line(!!push && near && (!onchain || push.status === "sent"), "oracle push", push ? `${push.status} ${push.px.toFixed(4)} at ${new Date(push.ts).toISOString()}${push.px.toFixed(4) === after.fp.toFixed(4) ? "" : " (±15% step toward the Form Price)"}` : "no push recorded after the result (is the pusher running with both signer keystores?)");
    if (onchain && pub && oracle) {
      // match lock (N-091): locked from kick-off; released after the result and price convergence
      const kick = Math.floor(new Date(f!.start_ts).getTime() / 1000);
      const applied = Math.floor(new Date(r.applied_at).getTime() / 1000);
      const [ls, le, , lastEnd] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "lockOf", args: [onchainClubId(club)] })) as readonly [bigint, bigint, bigint, bigint];
      const now = Math.floor(Date.now() / 1000);
      const activeNow = ls !== 0n && Number(ls) <= now && now < Number(le);
      const iso = (t: number | bigint) => new Date(Number(t) * 1000).toISOString();
      line(
        Number(lastEnd) >= applied || (activeNow && Number(ls) <= Math.max(kick, applied)),
        "match lock",
        activeNow ? `locked since ${iso(ls)} (until the price converges; at most ${iso(le)})` : Number(lastEnd) >= applied ? `lock ended ${iso(lastEnd)}, after the result was applied at ${iso(applied)}` : `no lock covered this match (last lock ended ${lastEnd ? iso(lastEnd) : "never"}); is the worker's match-lock part running?`,
      );
      const [px] = (await pub.readContract({ address: oracle, abi: clubOracleAbi, functionName: "priceOf", args: [onchainClubId(club)] })) as readonly [bigint, bigint, boolean];
      const last = (await sql<Row[]>`select px::float px from pushes where venue = 'ely' and club_id = ${club} and status = 'sent' order by ts desc limit 1`)[0];
      line(!!last && Math.abs(Number(px) / 1e8 - last.px) < 1e-6, "ClubOracle", `on chain ${Number(px) / 1e8}${last ? `, last sent ${last.px}` : px > 0n ? " but no sent row recorded (a pusher pass may still be running; run again in a minute)" : ""}`);
    }
  }
}
console.log(allOk ? "\nPASS" : "\nFAIL");
await sql.end();
process.exit(allOk ? 0 : 1);
