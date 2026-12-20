import { describe, expect, test } from "bun:test";
import { marketCatalog, TIER1_BOARD, TENNIS_FLAGSHIP_SLOT } from "../src/markets/catalog.ts";
import { buildPlan } from "../scripts/hip3-deploy.ts";
import { DEPLOY } from "../src/spec/params.ts";

/** O "Two tiers" with the owner's NFL wildcard (N-030): exactly these 15 flagship slots. */
const EXPECTED = [
  "Real Madrid", "Barcelona", "Manchester City", "Liverpool", "Arsenal", "Manchester United", "Bayern Munich",
  "Los Angeles Lakers", "Golden State Warriors", "Boston Celtics",
  "Dallas Cowboys", "Kansas City Chiefs", "New England Patriots",
  "India",
];

describe("Tier 1 flagship board", () => {
  const markets = marketCatalog();
  test("exactly 15 slots, no duplicates: 14 named clubs + the tennis slot", () => {
    expect(TIER1_BOARD).toHaveLength(DEPLOY.tier1MaxMarkets);
    expect(new Set(TIER1_BOARD).size).toBe(15);
    expect(TIER1_BOARD.at(-1)).toBe(TENNIS_FLAGSHIP_SLOT);
    const named = TIER1_BOARD.slice(0, 14).map((id) => markets.find((m) => m.clubId === id)?.name);
    expect(named).toEqual(EXPECTED);
  });
  test("the catalog's Tier 1 markets are exactly the 14 named clubs", () => {
    const t1 = markets.filter((m) => m.tier === 1).map((m) => m.clubId).sort();
    expect(t1).toEqual([...TIER1_BOARD.slice(0, 14)].sort());
    expect(markets.filter((m) => m.sport === "ten" && m.tier === 1)).toEqual([]); // tennis slot filled after 30 days
  });
  test("the HIP-3 deploy plan lists the same 14 clubs (Patriots included) and the tennis slot", () => {
    const plan = buildPlan({ route: "sub", dex: "clb", updater: "0x0000000000000000000000000000000000000001", truePx: new Map(markets.map((m) => [m.clubId, 100])) });
    expect(plan.assets).toHaveLength(15);
    expect(plan.assets.slice(0, 14).map((a) => a.clubId).sort()).toEqual([...TIER1_BOARD.slice(0, 14)].sort());
    expect(plan.assets[14]!.clubId.startsWith("ten:")).toBe(true);
    expect(plan.assets.find((a) => a.clubId === "nfl:patriots")?.coin).toBe("NE");
  });
});
