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
