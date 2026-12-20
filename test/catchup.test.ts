import { expect, test } from "bun:test";
import { missedDates } from "../src/services/catchup.ts";

test("missed games: their own date and UTC start date, today and yesterday left to the regular ingest", () => {
  const now = new Date("2026-12-17T22:00:00Z");
  const rows = [
    { id: "nba:reg:2026-12-12:heat:knicks", startTs: new Date("2026-12-13T01:30:00Z") },
    { id: "fb:EPL:2026-12-13:arsenal:bournemouth", startTs: new Date("2026-12-13T14:00:00Z") },
    { id: "fb:CUP-CDR:2026-12-16:girona:alaves", startTs: new Date("2026-12-16T20:00:00Z") },
    { id: "fb:CUP-CDR:2026-12-17:cadiz:sporting-gijon", startTs: new Date("2026-12-17T18:00:00Z") },
  ];
  expect(missedDates(rows, now)).toEqual(["2026-12-12", "2026-12-13"]);
  expect(missedDates([], now)).toEqual([]);
});
