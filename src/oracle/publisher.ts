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
  /**
   * sends prices; returns the clubs that were accepted. `deferred` clubs were not sent this pass
   * (ClubOracle's 10-minute interval, N-092) and are tried again next pass, unrecorded. `posted`
   * gives the price actually sent where the venue's own bound changed it slightly.
   */
  push(updates: { clubId: string; px: number }[]): Promise<{ ok: string[]; failed: string[]; deferred?: string[]; posted?: Record<string, number> }>;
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

/** updates per client call; each batch is recorded when done */
export const PUSH_BATCH = 50;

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
      // on change only, compared in the oracle's 1e8 units (a posted price is rounded to them)
      const prev = this.last.get(c);
      if (this.d.venue === "ely" && prev != null && Math.round(prev * 1e8) === Math.round(next * 1e8)) continue;
      updates.push({ clubId: c, px: next });
    }
    // in batches, each recorded as soon as it is done: a long first pass (~280 posts) shows its
    // progress and a crash part-way loses nothing already posted (N-090)
    const rows: PushRecord[] = [];
    for (let i = 0; i < updates.length; i += PUSH_BATCH) {
      const part = updates.slice(i, i + PUSH_BATCH);
      const res = await this.d.client.push(part);
      const ok = new Set(res.ok);
      const later = new Set(res.deferred ?? []);
      const at = new Date(Math.max(now.getTime(), Date.now()));
      const sent = part.filter((u) => !later.has(u.clubId)).map((u) => ({ ...u, px: res.posted?.[u.clubId] ?? u.px }));
      const batch: PushRecord[] = sent.map((u) => ({ ts: at, venue: this.d.venue, clubId: u.clubId, px: u.px, status: ok.has(u.clubId) ? (this.d.client.dryRun ? "dry-run" : "sent") : "failed" }));
      for (const u of sent) if (ok.has(u.clubId)) this.last.set(u.clubId, u.px);
      await this.d.store.record(batch);
      rows.push(...batch);
    }
    // halted records are written once per state change, not every 3 s
    const fresh = skipped.filter((s) => this.last!.get(`halted:${s.clubId}`) == null);
    for (const s of fresh) this.last.set(`halted:${s.clubId}`, 1);
    if (fresh.length) await this.d.store.record(fresh);
    return [...rows, ...fresh];
  }

  /**
   * True when the club's published price equals its true Form Price (no clamp steps left): the
   * match lock may then be released (N-091). Unknown (undefined) until the first pass has read
   * the published prices, or without a true price.
   */
  converged(clubId: string, truth: number | undefined): boolean | undefined {
    if (!this.last || truth == null) return undefined;
    const p = this.last.get(clubId);
    return p != null && Math.round(p * 1e8) === Math.round(truth * 1e8);
  }
}
