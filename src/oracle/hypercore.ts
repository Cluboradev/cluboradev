import { HIP3 } from "../spec/params.ts";
import type { VenueClient } from "./publisher.ts";

/**
 * oracle-pusher-hc (B§1, B§6): HyperCore `setOracle` for the Tier-1 dex every 3 s, unchanged
 * value between results. halt-guard: `haltTrading` only if a club is dissolved or expelled from
 * its league, settled at the last mark.
 */
export interface HyperCoreDeployer {
  setOracle(oraclePxs: Record<string, string>, markPxs: Record<string, string>): Promise<void>;
  haltTrading(asset: string, halted: boolean): Promise<void>;
}

/** HyperCore price strings: at most 5 significant figures and 6 − szDecimals decimals (perps). */
export function hcPx(px: number, szDecimals = 0): string {
  if (!(px > 0)) throw new Error("px must be positive");
  const sig = Number(px.toPrecision(5));
  const maxDec = Math.max(0, 6 - szDecimals);
  return String(Number(sig.toFixed(maxDec)));
}

export class HyperCoreOracleClient implements VenueClient {
  constructor(
    private deployer: HyperCoreDeployer,
    private assetOf: (clubId: string) => string | undefined,
    readonly dryRun: boolean,
  ) {}

  async push(updates: { clubId: string; px: number }[]) {
    const oracle: Record<string, string> = {};
    const ok: string[] = [];
    const failed: string[] = [];
    for (const u of updates) {
      const a = this.assetOf(u.clubId);
      if (!a) failed.push(u.clubId);
      else {
        oracle[a] = hcPx(u.px);
        ok.push(u.clubId);
      }
    }
    if (!ok.length) return { ok, failed };
    try {
      // mark price = oracle price: the oracle only moves on results (B§6)
      if (!this.dryRun) await this.deployer.setOracle(oracle, oracle);
      return { ok, failed };
    } catch (e) {
      console.error(`[oracle-pusher-hc] setOracle failed: ${(e as Error).message}`);
      return { ok: [], failed: [...failed, ...ok] };
    }
  }
}

/** one ±15% step from the last published price toward the Form Price (B§5), converging to it */
export function stepToward(last: number | undefined, target: number, maxMove = 0.15): number {
  if (last === undefined || !(last > 0)) return target;
  const hi = last * (1 + maxMove), lo = last * (1 - maxMove);
  return target > hi ? hi : target < lo ? lo : target;
}

export interface HcAsset {
  clubId: string;
  dex: string;
  coin: string;
  szDecimals: number;
}

/**
 * oracle-pusher-hc for the Tier-1 dexes (B§1, B§6; N-123): every pass (every 3 s) one setOracle per
 * dex with every asset of that dex ("Deployers are expected to call setOracle every 3 seconds even
 * with no changes"; externalPerpPxs "Must include all assets"). Each price is one ±15% step from the
 * last published one toward the Form Price of the same applied results Tier 2 posts (B§5), so a
 * result moves the oracle over a few passes. A halted club keeps its last mark (halt-guard).
 * Returns each dex's outcome; the price changes are recorded (venue "hc").
 */
/** Hyperliquid: "at least 2.5 seconds between calls"; "expected to call setOracle every 3 seconds" (a setting, never under 2.5 s) */
export const HL_PUSH_INTERVAL_MS = Math.max(2_500, Number(process.env.HL_PUSH_INTERVAL_MS ?? 3_000));

export class HcPusher {
  readonly last = new Map<string, number>();
  constructor(
    private d: {
      assets: HcAsset[];
      deployerFor: (dex: string) => Pick<HyperCoreDeployer, "setOracle">;
      truth: () => Promise<Map<string, number>>;
      halted?: () => Promise<Set<string>>;
      /** the prices the dexes hold now (read once at start), so a restart continues the path */
      initial?: () => Promise<Map<string, number>>;
      record?: (rows: { ts: Date; venue: string; clubId: string; px: number; status: string }[]) => Promise<void>;
      dryRun: boolean;
      log?: (m: string) => void;
    },
  ) {}
  private started = false;

  async step(now = new Date()): Promise<{ dex: string; ok: boolean; error?: string; changed: string[] }[]> {
    if (!this.started && this.d.initial) {
      for (const [c, px] of await this.d.initial()) if (px > 0) this.last.set(c, px);
      this.started = true;
    }
    const [truth, halted] = await Promise.all([this.d.truth(), this.d.halted?.() ?? Promise.resolve(new Set<string>())]);
    const byDex = new Map<string, HcAsset[]>();
    for (const a of this.d.assets) byDex.set(a.dex, [...(byDex.get(a.dex) ?? []), a]);
    const out: { dex: string; ok: boolean; error?: string; changed: string[] }[] = [];
    await Promise.all(
      [...byDex].map(async ([dex, assets]) => {
        const px: Record<string, string> = {};
        const next = new Map<string, number>();
        for (const a of assets) {
          const last = this.last.get(a.clubId);
          const target = truth.get(a.clubId);
          const v = halted.has(a.clubId) || target === undefined ? last : stepToward(last, target);
          if (v === undefined) continue;
          const s = hcPx(v, a.szDecimals);
          px[a.coin] = s;
          next.set(a.clubId, Number(s));
        }
        if (!Object.keys(px).length) return void out.push({ dex, ok: false, error: "no price for any asset", changed: [] });
        const changed = [...next].filter(([c, v]) => this.last.get(c) !== v).map(([c]) => c);
        try {
          // mark = oracle: the oracle only moves on results (B§6); Hyperliquid clamps mark moves to 1%
          if (!this.d.dryRun) await this.d.deployerFor(dex).setOracle(px, px);
          for (const [c, v] of next) this.last.set(c, v);
          if (changed.length) await this.d.record?.(changed.map((c) => ({ ts: now, venue: "hc", clubId: c, px: next.get(c)!, status: this.d.dryRun ? "dry-run" : "sent" })));
          out.push({ dex, ok: true, changed });
        } catch (e) {
          const msg = (e as Error).message.split("\n")[0]!;
          (this.d.log ?? ((m: string) => console.error(m)))(`[oracle-pusher-hc] ${dex}: setOracle failed: ${msg}`);
          out.push({ dex, ok: false, error: msg, changed: [] });
        }
      }),
    );
    return out;
  }
}

export type HaltReason = (typeof HIP3.haltReasons)[number];

export interface HaltRecord {
  clubId: string;
  asset: string;
  reason: HaltReason;
  at: Date;
  lastMark: string;
}

/**
 * halt-guard: the only path to `haltTrading`. Any reason other than "dissolved" or "expelled" is
 * refused. On halt, the oracle is held at the last mark (the pusher skips halted clubs), so the
 * market settles at the last mark (B§6).
 */
export class HaltGuard {
  private halted = new Map<string, HaltRecord>();
  constructor(private deployer: HyperCoreDeployer, private dryRun: boolean) {}

  async halt(clubId: string, asset: string, reason: string, lastMark: number, now = new Date()): Promise<HaltRecord> {
    if (!(HIP3.haltReasons as readonly string[]).includes(reason))
      throw new Error(`haltTrading refused: reason must be one of ${HIP3.haltReasons.join(", ")} (B§6)`);
    const mark = hcPx(lastMark);
    if (!this.dryRun) {
      await this.deployer.setOracle({ [asset]: mark }, { [asset]: mark });
      await this.deployer.haltTrading(asset, true);
    }
    const rec: HaltRecord = { clubId, asset, reason: reason as HaltReason, at: now, lastMark: mark };
    this.halted.set(clubId, rec);
    return rec;
  }

  haltedClubs(): Set<string> {
    return new Set(this.halted.keys());
  }

  list(): HaltRecord[] {
    return [...this.halted.values()];
  }
}

export const HC_PUSH_INTERVAL_MS = HIP3.oraclePushIntervalMs;
