import { z } from "zod";
import { networkFor } from "./networks.ts";

/**
 * Runtime configuration from env (the operator fills `.env`; no secrets in code or chat).
 * Secrets (signer keys) are read only by the services that need them, from the env file.
 */
const Env = z.object({
  DATABASE_URL: z.string().default("postgres://localhost:5432/clubora"),
  REDIS_URL: z.string().default("redis://127.0.0.1:6379"),
  API_PORT: z.coerce.number().default(8787),
  // 127.0.0.1 only by default: in production the Cloudflare Tunnel is the only way in, so the
  // geo header cannot be sent around the edge (N-131, docs/HOSTING.md)
  API_HOST: z.string().default("127.0.0.1"),
  // Elysium (Tier 2)
  ELYSIUM_RPC_URL: z.string().default(""),
  ELYSIUM_CHAIN_ID: z.coerce.number().default(99801),
  ELYSIUM_ORACLE: z.string().default(""),
  ELYSIUM_ENGINE: z.string().default(""),
  ELYSIUM_POOL: z.string().default(""),
  ELYSIUM_USDC: z.string().default(""),
  // the timelock that owns the contracts: a scheduled change raises an alert (review L-27)
  TIMELOCK: z.string().default(""),
  // HyperCore (Tier 1)
  HL_API_URL: z.string().default("https://api.hyperliquid-testnet.xyz"),
  HL_DEX: z.string().default(""),
  // Tier 1 route (B§2): sub = (a) sub-deployer on an existing exchange, launch = (b) Kinetiq Launch.
  // Unset = HIP-3 off: V1 is the Elysium launch, the flagship board comes in V2 (N-129)
  HIP3_ROUTE: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.enum(["sub", "launch"]).optional()),
  HL_BUILDER_ADDRESS: z.string().default(""),
  // services
  DRY_RUN: z.enum(["0", "1"]).default("1"),
  PAGER_WEBHOOK_URL: z.string().default(""),
});

/**
 * Tier-1 base builder fee (owner decision 2026-12-09, N-063): 0.05% = 5 bps = f 50 in Hyperliquid's
 * tenths of a basis point. The single source for POST /v1/orders and the ApproveBuilderFee request
 * (maximum 0.05%); CLBRStaking tiers cut it per user (src/orders/build.ts).
 */
export const HL_PERPS_BUILDER_FEE_CAP_TENTHS_BPS = 100; // Hyperliquid's maximum builder fee on perps: 0.1%
export const TIER1_BUILDER_FEE = { tenthsBps: 50, bps: 5, percent: "0.05%" } as const;
if (TIER1_BUILDER_FEE.tenthsBps > HL_PERPS_BUILDER_FEE_CAP_TENTHS_BPS) throw new Error("builder fee above the 0.1% perps cap");
if (`${TIER1_BUILDER_FEE.tenthsBps / 1000}%` !== TIER1_BUILDER_FEE.percent || TIER1_BUILDER_FEE.tenthsBps !== TIER1_BUILDER_FEE.bps * 10) throw new Error("builder fee units disagree");

export type Config = z.infer<typeof Env> & { geoBlocked: string[] };

/** HIP-3 Tier 1 runs only with HIP3_ROUTE set (V2); unset, the worker, API and app run Elysium only (V1, N-129) */
export const hip3On = (c: Pick<Config, "HIP3_ROUTE">): boolean => c.HIP3_ROUTE !== undefined;

/**
 * B§8 / O "Honest limits": a configurable jurisdiction list, enforced at the frontend. The
 * Overview names the US, the UK and India; others are added through GEO_BLOCKED (ISO 3166-1
 * alpha-2, comma-separated) (N-052).
 */
export const DEFAULT_GEO_BLOCKED = ["US", "GB", "IN"];

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const c = Env.parse(env);
  // allowed Elysium-side chains only; a test-only chain never runs with Hyperliquid mainnet (N-084)
  const n = networkFor(c.ELYSIUM_CHAIN_ID);
  if (n.testOnly && !c.HL_API_URL.includes("testnet")) throw new Error(`chain ${n.chainId} is test-only; it cannot run with Hyperliquid mainnet`);
  const extra = (env.GEO_BLOCKED ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  return { ...c, geoBlocked: [...new Set([...DEFAULT_GEO_BLOCKED, ...extra])] };
}
