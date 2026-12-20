import { Hono, type Context, type Next } from "hono";
import { initTRPC, TRPCError } from "@trpc/server";
import { trpcServer } from "@hono/trpc-server";
import { z } from "zod";
import { SPORTS, type Sport } from "../spec/params.ts";
import { methodology } from "../content/methodology.ts";
import { NOT_AFFILIATED } from "../content/legal.ts";
import type { Tier1Reader } from "./tier1.ts";
import { buildOrder, OrderError, type OrderEnv, type OrderRequest } from "../orders/build.ts";
import type { UnsignedTx } from "../orders/gas.ts";
import type { Address } from "viem";
import type { ApiData } from "./data.ts";
import type { KV } from "../infra/kv.ts";
import type { ScaleSchedule } from "../price/price-map.ts";
import { K } from "../indexer/elysium.ts";
import { onchainClubId } from "../markets/catalog.ts";
import type { DeskReader } from "./desk.ts";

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
  /** Tier 1 (HIP-3) reads; absent when no Hyperliquid deployment is configured */
  tier1?: Tier1Reader;
  /** Tier 2 gas limits (N-108): each transaction estimated from the user × 1.5 (addGasLimits on the Elysium RPC) */
  tier2Gas?: (user: Address, txs: UnsignedTx[]) => Promise<UnsignedTx[]>;
  /**
   * POST /v1/orders and the orders.build procedure (each builds and estimates on the RPC): at most
   * `perMinute` per client (audit 2026-12-11 L-11, N-111). Default 20.
   */
  orderLimit?: { perMinute: number; clientKey?: (req: Request, env: unknown) => string };
  /** the commit this server was built from (N-099): BUILD_SHA, else git at start */
  build?: { sha: string; dirty: boolean };
  /** the dashboard's desk data: tables, indexer and contracts, read-only (N-116) */
  desk?: DeskReader;
  /**
   * Geo-block at the API (O "Not available in the US, the UK or India", N-119): the request header
   * the trusted edge sets to the client's ISO country (e.g. "cf-ipcountry"). Order building is
   * refused (451) for a blocked country. Unset: no edge in front, nothing to read.
   */
  geoHeader?: string;
}

const OrderBody = z.union([
  // Tier 2: close a position (N-108)
  z.object({ tier: z.literal(2), action: z.literal("close"), user: z.string().regex(/^0x[0-9a-fA-F]{40}$/), posId: z.string().regex(/^\d+$/) }),
  // Tier 1: move free margin from the club's dex back to the main perps balance
  z.object({ tier: z.literal(1), action: z.literal("withdraw"), clubId: z.string(), user: z.string().regex(/^0x[0-9a-fA-F]{40}$/), margin: z.string().regex(/^\d+(\.\d+)?$/) }),
  // Tier 1: reduce-only close on the flagship's dex, optionally moving the margin back
  z.object({ tier: z.literal(1), action: z.literal("close"), clubId: z.string(), side: z.enum(["long", "short"]), user: z.string().regex(/^0x[0-9a-fA-F]{40}$/), amount: z.string().regex(/^\d+(\.\d+)?$/), leverage: z.number().positive(), limitPx: z.number().positive(), margin: z.string().regex(/^\d+(\.\d+)?$/).optional() }),
  z.object({
  tier: z.union([z.literal(1), z.literal(2)]),
  action: z.literal("open").optional(),
  clubId: z.string(),
  side: z.enum(["long", "short"]),
  user: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  leverage: z.number().positive(),
  limitPx: z.number().positive().optional(),
  margin: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  }),
]);

const wrap = <T,>(body: T) => ({ ...body, notAffiliated: NOT_AFFILIATED });
const Wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

/** N-086: the sport's name is accepted wherever a sport id is; responses always use the short id. */
export const SPORT_NAMES: Record<string, Sport> = { football: "fb", soccer: "fb", nfl: "nfl", nba: "nba", tennis: "ten", cricket: "cri" };
export const sportParam = (v: string | undefined): Sport | undefined => (v ? (SPORT_NAMES[v.toLowerCase()] ?? (v as Sport)) : undefined);

export function createApp(d: ApiDeps) {
  // no stack traces or internal messages in responses, whatever NODE_ENV says (N-114); the server
  // log keeps them
  const desk = () => {
    if (!d.desk) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Elysium RPC and contracts not configured" });
    return d.desk;
  };
  const blocked = new Set(d.geoBlocked.map((c) => c.toUpperCase()));
  // with an edge header configured, a request without it did not come through the edge: refused
  // (fail closed, N-130); without one, the frontend blocks and the API refuses nothing by country
  const isBlocked = (country?: string | null) => (d.geoHeader ? !country || blocked.has(country.toUpperCase()) : false);
  type Ctx = { country?: string | null };
  const t = initTRPC.context<Ctx>().create({
    isDev: false,
    errorFormatter: ({ shape, error }) => {
      const { stack: _stack, ...data } = shape.data as typeof shape.data & { stack?: string };
      return error.code === "INTERNAL_SERVER_ERROR" ? { ...shape, message: "internal error", data } : { ...shape, data };
    },
  });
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
    tier1: t.router({
      status: t.procedure.query(async () => wrap(d.tier1 ? await d.tier1.status() : { live: false, markets: [] })),
      account: t.procedure.input(z.object({ wallet: Wallet })).query(async ({ input }) => wrap(d.tier1 ? await d.tier1.account(input.wallet, (await d.feeDiscountBps?.(input.wallet).catch(() => 0)) ?? 0) : { live: false })),
    }),
    orders: t.router({
      build: t.procedure.input(OrderBody).mutation(async ({ input, ctx }) => {
        if (isBlocked(ctx.country)) throw new TRPCError({ code: "FORBIDDEN", message: GEO_MESSAGE });
        try {
          const feeDiscountBps = (await d.feeDiscountBps?.(input.user)) ?? 0;
          const order = buildOrder(input as OrderRequest, { ...d.orderEnv, feeDiscountBps });
          if (order.tier !== 2) return wrap(order as object);
          // N-108 (owner decision): every Tier 2 transaction carries a gas limit, the estimate × 1.5
          if (!d.tier2Gas) throw new OrderError("Elysium RPC not configured: Tier 2 orders need gas limits");
          return wrap({ ...order, transactions: await d.tier2Gas(input.user as Address, order.transactions) });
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
      geo: t.procedure.query(({ ctx }) => wrap({ blocked: d.geoBlocked, enforcedAt: d.geoHeader ? "api" : "frontend", country: (ctx as Ctx).country ?? null, allowed: !isBlocked((ctx as Ctx).country) })),
      // the dashboard desk (N-116): read-only views over the tables, the indexer and the contracts
      board: t.procedure.query(async () => wrap({ clubs: await desk().board() })),
      club: t.procedure.input(z.object({ id: z.string() })).query(async ({ input }) => {
        const c = await desk().club(input.id);
        if (!c) throw new TRPCError({ code: "NOT_FOUND" });
        return wrap(c);
      }),
      params: t.procedure.query(async () => wrap(await desk().params())),
      account: t.procedure.input(z.object({ wallet: Wallet })).query(async ({ input }) => wrap(await desk().account(input.wallet as Address))),
      results: t.procedure.query(async () => wrap({ results: await desk().results() })),
      promotion: t.procedure.input(z.object({ wallet: Wallet.optional() }).optional()).query(async ({ input }) => wrap(await desk().promotion(input?.wallet as Address | undefined))),
      myLeagues: t.procedure.input(z.object({ wallet: Wallet })).query(async ({ input }) => wrap({ leagues: await desk().leagues(input.wallet as Address) })),
    }),
  });

  const app = new Hono();
  const limiter = new RateLimiter(d.orderLimit?.perMinute ?? 20, 60_000);
  const keyOf = d.orderLimit?.clientKey ?? defaultClientKey;
  const limitOrders = async (c: Context, next: Next) => {
    if (c.req.method === "POST" || c.req.path.includes("orders.build")) {
      // a tRPC batch ("/trpc/orders.build,orders.build,...") runs every call in it: each takes a token
      const n = c.req.path.startsWith("/trpc/") ? Math.max(1, decodeURIComponent(c.req.path.slice(6)).split(",").filter((x) => x === "orders.build").length) : 1;
      const wait = limiter.take(keyOf(c.req.raw, c.env), Date.now(), n);
      if (wait > 0) {
        c.header("Retry-After", String(Math.ceil(wait / 1000)));
        return c.json(wrap({ error: "too many order requests: try again shortly" }), 429);
      }
    }
    await next();
  };
  app.use("/v1/orders", limitOrders);
  app.use("/trpc/*", async (c, next) => (c.req.path.includes("orders.build") ? limitOrders(c, next) : next()));
  const countryOf = (req: Request) => (d.geoHeader ? req.headers.get(d.geoHeader)?.trim().toUpperCase() || null : null);
  // the geo-block is enforced here, before any order is built (N-119)
  app.use("/v1/orders", async (c, next) => {
    if (isBlocked(countryOf(c.req.raw))) return c.json(wrap({ error: GEO_MESSAGE }), 451);
    await next();
  });
  app.use("/trpc/*", async (c, next) => {
    if (c.req.path.includes("orders.build") && isBlocked(countryOf(c.req.raw))) return c.json(wrap({ error: GEO_MESSAGE }), 451);
    await next();
  });
  const callerFor = (req: Request) => t.createCallerFactory(router)({ country: countryOf(req) });
  const run = async <T,>(c: { json: (b: unknown, s?: number) => Response }, fn: () => Promise<T>) => {
    try {
      return c.json(await fn());
    } catch (e) {
      if (e instanceof TRPCError && e.code !== "INTERNAL_SERVER_ERROR") return c.json(wrap({ error: e.message || e.code }), e.code === "NOT_FOUND" ? 404 : 400);
      throw e;
    }
  };

  // ops, not data (N-099): which commit is running, so a deployment can be tied to an audit
  app.get("/health", (c) => c.json({ ok: true, sha: d.build?.sha ?? "unknown", dirty: d.build?.dirty ?? false }));

  // ── B§10, exactly these six ──
  // ?sport= takes the short id (fb, nfl, nba, ten, cri) or the sport's name (N-086)
  app.get("/v1/clubs", (c) => run(c, () => callerFor(c.req.raw).clubs.list({ sport: sportParam(c.req.query("sport")) })));
  app.get("/v1/clubs/:id", (c) => run(c, () => callerFor(c.req.raw).clubs.get({ id: c.req.param("id") })));
  app.get("/v1/clubs/:id/history", (c) => run(c, () => callerFor(c.req.raw).clubs.history({ id: c.req.param("id") })));
  app.get("/v1/results/:fixtureId", (c) => run(c, () => callerFor(c.req.raw).results.get({ fixtureId: c.req.param("fixtureId") })));
  app.get("/v1/methodology/:sport", (c) => run(c, () => callerFor(c.req.raw).methodology.get({ sport: sportParam(c.req.param("sport")) as Sport })));
  app.post("/v1/orders", async (c) =>
    run(c, async () => {
      const body = await c.req.json().catch(() => {
        throw new TRPCError({ code: "BAD_REQUEST", message: "body is not JSON" });
      });
      return callerFor(c.req.raw).orders.build(body as never);
    }),
  );

  app.use("/trpc/*", trpcServer({ router, createContext: (_o, c) => ({ country: countryOf(c.req.raw) }), onError: ({ error, path }) => error.code === "INTERNAL_SERVER_ERROR" && console.error(`[api] ${path ?? "?"}:`, error.cause ?? error) }));
  app.onError((e, c) => {
    console.error(`[api] ${c.req.method} ${c.req.path}:`, e);
    return c.json({ error: "internal error" }, 500);
  });
  return { app, router };
}

/** shown when the trusted edge reports a blocked country (O: not available in the US, the UK or India) */
export const GEO_MESSAGE = "Clubora is not available in your country.";

export type AppRouter = ReturnType<typeof createApp>["router"];

/** a sliding one-window count per client key; returns ms to wait (0 = allowed and counted) */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private lastSweep = 0;
  constructor(private max: number, private windowMs: number) {}
  /** takes `n` tokens at once (all or none) */
  take(key: string, now = Date.now(), n = 1): number {
    const from = now - this.windowMs;
    // forget idle clients at most once per window (not on every call), so many keys cost no CPU per request
    if (now - this.lastSweep >= this.windowMs) {
      this.lastSweep = now;
      for (const [k, v] of this.hits) if (!v.some((t) => t > from)) this.hits.delete(k);
    }
    const h = (this.hits.get(key) ?? []).filter((t) => t > from);
    if (h.length + n > this.max) {
      this.hits.set(key, h);
      return n > this.max ? this.windowMs : (h[h.length + n - this.max - 1] ?? now) + this.windowMs - now;
    }
    for (let i = 0; i < n; i++) h.push(now);
    this.hits.set(key, h);
    return 0;
  }
}

/**
 * Behind one reverse proxy: the address that proxy appended, the LAST X-Forwarded-For entry. Earlier
 * entries are whatever the client sent, so using the first would let a client pick its own key and
 * skip the limit.
 */
export function proxiedClientKey(req: Request, env: unknown): string {
  const last = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return last ? clientNet(last) : defaultClientKey(req, env);
}

/** the client's address from Bun's server (c.env when served by Bun.serve); "local" in tests */
export function defaultClientKey(req: Request, env: unknown): string {
  const s = env as { requestIP?: (r: Request) => { address: string } | null } | undefined;
  const a = s?.requestIP?.(req)?.address;
  return a ? clientNet(a) : "local";
}

/**
 * The key one client is limited under: an IPv4 address as is, an IPv6 address by its /64 (one
 * home or server usually gets a whole /64, so keying each address would let it rotate through
 * them). IPv4-mapped IPv6 (::ffff:1.2.3.4) counts as the IPv4 address. Anything else is used as is.
 */
export function clientNet(addr: string): string {
  const a = addr.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!a.includes(":")) return a;
  const v4 = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a)?.[1];
  const halves = (v4 ? a.slice(0, -v4.length) + "0:0" : a).split("::");
  if (halves.length > 2) return a;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = [...head, ...Array(halves.length === 2 ? Math.max(8 - head.length - tail.length, 0) : 0).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return a;
  const n = groups.map((g) => parseInt(g, 16));
  if (v4 && n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return v4; // ::ffff:1.2.3.4
  return `${n.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}
