import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { MemoryKV } from "../src/infra/kv.ts";
import { K } from "../src/indexer/elysium.ts";
import { onchainClubId, marketCatalog } from "../src/markets/catalog.ts";
import { candidate, tennisFlagship, volume30d, record, slotPlan, markListed } from "../src/services/promotion.ts";
import { rankMembers } from "../src/services/leagues.ts";
import { buildOrder } from "../src/orders/build.ts";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { clubs, promotions } from "../src/db/schema.ts";

const markets = marketCatalog();
const today = new Date("2027-04-01T00:00:00Z");
const day = (n: number) => new Date(today.getTime() - n * 86_400_000).toISOString().slice(0, 10);

async function seedVolumes(kv: MemoryKV) {
  await kv.zincrby(K.volume(onchainClubId("fb:sunderland"), day(1)), 3_000_000, "notional");
  await kv.zincrby(K.volume(onchainClubId("fb:sunderland"), day(29)), 1_000_000, "notional");
  await kv.zincrby(K.volume(onchainClubId("fb:sunderland"), day(30)), 9_000_000, "notional"); // outside 30 days
  await kv.zincrby(K.volume(onchainClubId("nba:spurs"), day(2)), 3_500_000, "notional");
  await kv.zincrby(K.volume(onchainClubId("fb:real-madrid"), day(2)), 99_000_000, "notional"); // Tier 1 already
  await kv.zincrby(K.volume(onchainClubId("ten:atp-alcaraz-c"), day(3)), 800_000, "notional");
  await kv.zincrby(K.volume(onchainClubId("ten:wta-gauff-c"), day(3)), 900_000, "notional");
}

describe("monthly promotion (B§2)", () => {
  test("candidate = top Tier-2 market by 30-day volume", async () => {
    const kv = new MemoryKV();
    await seedVolumes(kv);
    expect(await volume30d(kv, "fb:sunderland", today)).toBe(4_000_000);
    expect(await candidate(kv, markets, today)).toEqual({ clubId: "fb:sunderland", volume30d: 4_000_000 });
  });
  test("most-traded tennis player joins the flagship board", async () => {
    const kv = new MemoryKV();
    await seedVolumes(kv);
    expect((await tennisFlagship(kv, markets, today))?.clubId).toBe("ten:wta-gauff-c");
  });
  test("slot plan: registerAsset with the B§6 config; a full board is refused", () => {
    const m = markets.find((x) => x.clubId === "fb:sunderland")!;
    const p = slotPlan("clb", m, 104.2, 14);
    expect(p.asset).toMatchObject({ coin: "SUN", maxLeverage: 3, onlyIsolated: true, oiCapUsd: 750_000, oraclePx: "104.2" });
    expect(() => slotPlan("clb", m, 104.2, 15)).toThrow(/full/);
  });
});

describe("staking cuts the Tier 1 builder fee too (O, N-063)", () => {
  test("a 25% staking tier takes f from 50 to 37 (rounded down)", () => {
    const env = { isMainnet: false, builder: "0x00000000000000000000000000000000000000b1" as const, hcAssetIndex: () => 110000, elysium: { chainId: 99801 }, feeDiscountBps: 2500 };
    const o = buildOrder({ tier: 1, clubId: "fb:arsenal", side: "long", user: "0x0000000000000000000000000000000000000abc", amount: "1", leverage: 2, limitPx: 100 }, env) as any;
    expect(o.steps[1].action.builder.f).toBe(37);
  });
});

describe("fan leagues ranked by season PnL", () => {
  test("members ordered by indexed PnL", async () => {
    const kv = new MemoryKV();
    await kv.zincrby(K.pnl("2027"), 120, "0xaaa");
    await kv.zincrby(K.pnl("2027"), -40, "0xbbb");
    expect(await rankMembers(kv, "2027", ["0xBBB", "0xaaa", "0xccc"])).toEqual([
      { rank: 1, wallet: "0xaaa", pnl: 120 },
      { rank: 2, wallet: "0xccc", pnl: 0 },
      { rank: 3, wallet: "0xbbb", pnl: -40 },
    ]);
  });
});

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/clubora_test";
let reachable = true;
try {
  const s = postgres(url, { max: 1, connect_timeout: 3 });
  await s`select 1`;
  await s.end();
} catch {
  reachable = false;
}

describe.skipIf(!reachable)("promotions table", () => {
  const { sql, db } = connect(url);
  beforeAll(async () => {
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    await admin.end();
    await runMigrations(url);
    await db.insert(clubs).values({ id: "fb:sunderland", sport: "fb", name: "Sunderland", ticker: "SUN", league: "EPL", tier: 2, hcAsset: null, active: true });
  });
  afterAll(async () => sql.end());
  test("round outcome recorded with month, club, 30-day volume, vote %, auction price; club becomes Tier 1 once listed", async () => {
    await record(db, { month: "2027-04", clubId: "fb:sunderland", volume30d: 4_000_000, votePct: 62.5, passed: true, auctionPxHype: 512.3 });
    const rows = await db.select().from(promotions);
    expect(rows).toEqual([{ month: "2027-04", clubId: "fb:sunderland", volume30d: "4000000", votePct: "62.5", auctionPxHype: "512.3" }]);
    await markListed(db, "fb:sunderland", "SUN");
    const [c] = await db.select().from(clubs);
    expect(c).toMatchObject({ tier: 1, hcAsset: "SUN" });
  });
});
