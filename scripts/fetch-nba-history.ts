/**
 * Seeding data for NBA (B§4 "Seeding"): final scores from the ESPN public scoreboard, one request
 * per day, sequential. Regular season, play-in and playoffs; preseason and All-Star excluded.
 * Usage: bun scripts/fetch-nba-history.ts <firstSeasonStartYear> <lastSeasonStartYear> <outDir>
 */
const [first, last, out] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]!];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (let y = first; y <= last; y++) {
  const rows = ["date,home,away,home_score,away_score,status,season_type,espn_id"];
  const end = Math.min(Date.UTC(y + 1, 5, 30), Date.now() - 86_400_000);
  for (let t = Date.UTC(y, 9, 1); t <= end; t += 86_400_000) {
    const ymd = new Date(t).toISOString().slice(0, 10).replaceAll("-", "");
    let j: any;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${ymd}`, { headers: { "user-agent": "clubora-seeding/1.0" } });
        if (res.ok) { j = await res.json(); break; }
      } catch {}
      await sleep(2000 * (attempt + 1));
    }
    if (!j) { console.error("FAILED", ymd); continue; }
    for (const e of j.events ?? []) {
      const st = e.season?.type;
      if (st !== 2 && st !== 3 && st !== 5) continue;
      const c = e.competitions?.[0];
      if (!c || c.status?.type?.name !== "STATUS_FINAL") continue;
      const h = c.competitors.find((x: any) => x.homeAway === "home");
      const a = c.competitors.find((x: any) => x.homeAway === "away");
      const status = (c.status.period ?? 4) > 4 ? "final_aet" : "final";
      rows.push([e.date.slice(0, 10), h.team.abbreviation, a.team.abbreviation, h.score, a.score, status, st, e.id].join(","));
    }
    await sleep(250);
  }
  await Bun.write(`${out}/${y}-${String(y + 1).slice(2)}.csv`, rows.join("\n") + "\n");
  console.log(y, rows.length - 1);
}
