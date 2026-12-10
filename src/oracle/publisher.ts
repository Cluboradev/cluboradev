import { clampStep } from "../price/price-map.ts";

/**
 * Shared core of oracle-pusher-hc and oracle-pusher-ely (B§1, B§5, B§6).
 * - The published price moves at most ±15% per push toward the true Form Price and converges.
 * - HyperCore: every Tier-1 club is pushed every 3 s, unchanged between results ("cadence").
 * - Elysium: a club is pushed only when its next published price differs ("on change").
 * Every push is recorded in `pushes` (B§9).
 */
export type Venue = "hc" | "ely";

export interface PushRecord {
  ts: Date;
  venue: Venue;
  clubId: string;
  px: number;
  status: string; // sent | failed | dry-run | halted
}

export interface PushStore {
  lastPublished(venue: Venue): Promise<Map<string, number>>;
  record(rows: PushRecord[]): Promise<void>;
}

export interface VenueClient {
  /** sends prices; returns the clubs that were accepted */
  push(updates: { clubId: string; px: number }[]): Promise<{ ok: string[]; failed: string[] }>;
  readonly dryRun: boolean;
}

export interface PublisherDeps {
  venue: Venue;
  store: PushStore;
  client: VenueClient;
  /** true Form Price per club (from the latest ratings) */
  truth: () => Promise<Map<string, number>>;
  /** clubs this venue serves (Tier 1 for hc, all markets for ely) */
  clubs: () => Promise<string[]>;
  /** clubs not to push (halted on HyperCore) */
  halted?: () => Promise<Set<string>>;
}

export class Publisher {
  private last: Map<string, number> | null = null;
  constructor(private d: PublisherDeps) {}

  async step(now = new Date()): Promise<PushRecord[]> {
    if (!this.last) this.last = await this.d.store.lastPublished(this.d.venue);
    const truth = await this.d.truth();
    const halted = (await this.d.halted?.()) ?? new Set<string>();
    const updates: { clubId: string; px: number }[] = [];
    const skipped: PushRecord[] = [];
    for (const c of await this.d.clubs()) {
      const t = truth.get(c);
      if (t == null) continue;
      if (halted.has(c)) {
        skipped.push({ ts: now, venue: this.d.venue, clubId: c, px: this.last.get(c) ?? t, status: "halted" });
        continue;
      }
      const next = clampStep(this.last.get(c), t);
      if (this.d.venue === "ely" && this.last.get(c) === next) continue; // on change only
      updates.push({ clubId: c, px: next });
    }
    const rows: PushRecord[] = [];
    if (updates.length) {
      const res = await this.d.client.push(updates);
      const ok = new Set(res.ok);
      for (const u of updates) {
        const sent = ok.has(u.clubId);
        if (sent) this.last.set(u.clubId, u.px);
        rows.push({ ts: now, venue: this.d.venue, clubId: u.clubId, px: u.px, status: sent ? (this.d.client.dryRun ? "dry-run" : "sent") : "failed" });
      }
    }
    // halted records are written once per state change, not every 3 s
    const fresh = skipped.filter((s) => this.last!.get(`halted:${s.clubId}`) == null);
    for (const s of fresh) this.last.set(`halted:${s.clubId}`, 1);
    const all = [...rows, ...fresh];
    if (all.length) await this.d.store.record(all);
    return all;
  }
}
