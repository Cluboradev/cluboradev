import { describe, expect, test } from "bun:test";
import { sourceCounts } from "../src/ingest/source-probe.ts";

describe("source probe (B§3: at least 3 independent public sources)", () => {
  test("counts sources per result and lists results under 3, per competition", () => {
    const r = sourceCounts(["ten:atp-hard:2026-12-10:a:b", "ten:atp-clay:2026-05-10:c:d"], [
      { fixtureId: "ten:atp-hard:2026-12-10:a:b", source: "espn" },
      { fixtureId: "ten:atp-clay:2026-05-10:c:d", source: "espn" },
      { fixtureId: "ten:atp-clay:2026-05-10:c:d", source: "thesportsdb" },
      { fixtureId: "ten:atp-clay:2026-05-10:c:d", source: "tennis-data" },
      { fixtureId: "ten:atp-clay:2026-05-10:c:d", source: "espn" },
    ]);
    expect(r["ten:atp-hard"]).toEqual({ matches: 1, bySource: { espn: 1 }, under3: ["a v b (espn)"] });
    expect(r["ten:atp-clay"]!.under3).toEqual([]);
    expect(r["ten:atp-clay"]!.bySource).toEqual({ espn: 1, thesportsdb: 1, "tennis-data": 1 });
  });
});
