import { Hono } from "hono";
import { initTRPC, TRPCError } from "@trpc/server";
import { trpcServer } from "@hono/trpc-server";
import { z } from "zod";
import { SPORTS, type Sport } from "../spec/params.ts";
import { methodology } from "../content/methodology.ts";
import { NOT_AFFILIATED } from "../content/legal.ts";
import { buildOrder, OrderError, type OrderEnv, type OrderRequest } from "../orders/build.ts";
import type { ApiData } from "./data.ts";
import type { KV } from "../infra/kv.ts";
import type { ScaleSchedule } from "../price/price-map.ts";
import { K } from "../indexer/elysium.ts";
import { onchainClubId } from "../markets/catalog.ts";

/**
 * api (Hono/tRPC, B§1, B§10). REST routes are exactly the six of B§10. The same procedures, plus
 * the app-facing data of B§8 (club page extras, live banner, share cards, fan leagues, geo list),
 * are on the tRPC router at /trpc (N-059). Every response carries the not-affiliated text (O).
 */
export interface ApiDeps {
  data: ApiData;
  kv: KV;
  scales: ScaleSchedule;
  orderEnv: OrderEnv;
  geoBlocked: string[];
  leagues?: { list(): Promise<unknown[]>; get(id: string): Promise<unknown | null> };
  /** CLBRStaking fee cut for a user (bps); absent = no cut */
  feeDiscountBps?: (user: string) => Promise<number>;
}

const OrderBody = z.object({
  tier: z.union([z.literal(1), z.literal(2)]),
  clubId: z.string(),
  side: z.enum(["long", "short"]),
  user: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  leverage: z.number().positive(),
  limitPx: z.number().positive().optional(),
});

const wrap = <T,>(body: T) => ({ ...body, notAffiliated: NOT_AFFILIATED });

export function createApp(d: ApiDeps) {
  const t = initTRPC.create();
  const sportSchema = z.enum(SPORTS);

  const router = t.router({
    clubs: t.router({
      list: t.procedure.input(z.object({ sport: sportSchema.optional() }).optional()).query(async ({ input }) => wrap({ clubs: await d.data.listClubs(input?.sport) })),
      get: t.procedure.input(z.object({ id: z.string() })).query(async ({ input }) => {
        const c = await d.data.club(input.id);
        if (!c) throw new TRPCError({ code: "NOT_FOUND" });
        return wrap(c);
      }),
      history: t.procedure.input(z.object({ id: z.string() })).query(async ({ input }) => wrap({ id: input.id, history: await d.data.history(input.id) })),
    }),
    results: t.router({
      get: t.procedure.input(z.object({ fixtureId: z.string() })).query(async ({ input }) => {
        const r = await d.data.result(input.fixtureId);
        if (!r) throw new TRPCError({ code: "NOT_FOUND" });
        return wrap(r);
      }),
    }),
    methodology: t.router({ get: t.procedure.input(z.object({ sport: sportSchema })).query(({ input }) => wrap(methodology(input.sport, d.scales.list(input.sport)))) }),
    orders: t.router({
      build: t.procedure.input(OrderBody).mutation(async ({ input }) => {
        try {
          const feeDiscountBps = (await d.feeDiscountBps?.(input.user)) ?? 0;
          return wrap(buildOrder(input as OrderRequest, { ...d.orderEnv, feeDiscountBps }) as object);
        } catch (e) {
          if (e instanceof OrderError) throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
          throw e;
        }
      }),
    }),
    // B§8 app-facing data
    app: t.router({
      clubPage: t.procedure.input(z.object({ id: z.string(), season: z.string().optional() })).query(async ({ input }) => {
        const c = await d.data.club(input.id);
        if (!c) throw new TRPCError({ code: "NOT_FOUND" });
        const season = input.season ?? String(new Date().getUTCFullYear());
        const supporters = await d.kv.zrevrange(K.supporters(onchainClubId(input.id), season), 0, 19);
        return wrap({
          club: c,
          chart: await d.data.history(input.id),
          backAction: { tier: c.tier, clubId: c.id, side: "long", label: `Back ${c.name}` },
          supporterLeaderboard: supporters.map(([wallet, notional], i) => ({ rank: i + 1, wallet, notional })),
          season,
        });
      }),
      liveBanner: t.procedure.input(z.object({ homeName: z.string(), awayName: z.string() })).query(async ({ input }) => {
        const raw = await d.kv.get(`clubora:live:${input.homeName}|${input.awayName}`);
        return wrap({ live: raw ? JSON.parse(raw) : null, priceFrozenUntilFullTime: true });
      }),
      shareCard: t.procedure.input(z.object({ clubId: z.string(), wallet: z.string(), kind: z.enum(["pnl", "backed-before", "full-time"]) })).query(async ({ input }) => {
        const c = await d.data.club(input.clubId);
        if (!c) throw new TRPCError({ code: "NOT_FOUND" });
        return wrap({ kind: input.kind, club: { name: c.name, ticker: c.ticker }, formPrice: c.formPrice, nextFixture: c.nextFixture, wallet: input.wallet });
      }),
      leagues: t.procedure.query(async () => wrap({ leagues: (await d.leagues?.list()) ?? [] })),
      league: t.procedure.input(z.object({ id: z.string() })).query(async ({ input }) => wrap({ league: (await d.leagues?.get(input.id)) ?? null })),
      geo: t.procedure.query(() => wrap({ blocked: d.geoBlocked, enforcedAt: "frontend" })),
    }),
  });

  const app = new Hono();
  const caller = t.createCallerFactory(router)({});
  const run = async <T,>(c: { json: (b: unknown, s?: number) => Response }, fn: () => Promise<T>) => {
    try {
      return c.json(await fn());
    } catch (e) {
      if (e instanceof TRPCError) return c.json(wrap({ error: e.message || e.code }), e.code === "NOT_FOUND" ? 404 : 400);
      throw e;
    }
  };

  // ── B§10, exactly these six ──
  app.get("/v1/clubs", (c) => run(c, () => caller.clubs.list({ sport: (c.req.query("sport") || undefined) as Sport | undefined })));
  app.get("/v1/clubs/:id", (c) => run(c, () => caller.clubs.get({ id: c.req.param("id") })));
  app.get("/v1/clubs/:id/history", (c) => run(c, () => caller.clubs.history({ id: c.req.param("id") })));
  app.get("/v1/results/:fixtureId", (c) => run(c, () => caller.results.get({ fixtureId: c.req.param("fixtureId") })));
  app.get("/v1/methodology/:sport", (c) => run(c, () => caller.methodology.get({ sport: c.req.param("sport") as Sport })));
  app.post("/v1/orders", async (c) => run(c, async () => caller.orders.build(await c.req.json())));

  app.use("/trpc/*", trpcServer({ router }));
  return { app, router };
}

export type AppRouter = ReturnType<typeof createApp>["router"];
