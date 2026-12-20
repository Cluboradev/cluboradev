/**
 * HOLD state per club (B§3 "A disagreement triggers HOLD for that club and pages on-call";
 * B§7 "New opens pause for a club during HOLD"). The spec has no table for holds; they live in
 * Redis in production (N-020) and in memory here.
 */
export interface HoldRecord {
  clubId: string;
  fixtureId: string;
  since: Date;
  reason: string;
}

export interface HoldRegistry {
  set(h: HoldRecord): Promise<void>;
  clear(clubId: string, fixtureId: string): Promise<void>;
  isHeld(clubId: string): Promise<boolean>;
  list(): Promise<HoldRecord[]>;
}

export class MemoryHolds implements HoldRegistry {
  private m = new Map<string, HoldRecord>();
  private key = (c: string, f: string) => `${c}|${f}`;
  async set(h: HoldRecord) {
    this.m.set(this.key(h.clubId, h.fixtureId), h);
  }
  async clear(c: string, f: string) {
    this.m.delete(this.key(c, f));
  }
  async isHeld(c: string) {
    for (const h of this.m.values()) if (h.clubId === c) return true;
    return false;
  }
  async list() {
    return [...this.m.values()];
  }
}

/** On-call paging (B§3). Webhook URL from env PAGER_WEBHOOK_URL; nothing is sent when unset. */
export interface Pager {
  page(summary: string, detail: Record<string, unknown>): Promise<void>;
}

export class MemoryPager implements Pager {
  pages: { summary: string; detail: Record<string, unknown> }[] = [];
  async page(summary: string, detail: Record<string, unknown>) {
    this.pages.push({ summary, detail });
  }
}

export class WebhookPager implements Pager {
  constructor(private url = process.env.PAGER_WEBHOOK_URL ?? "", private fetcher: typeof fetch = fetch) {}
  async page(summary: string, detail: Record<string, unknown>) {
    if (!this.url) {
      console.error(`[page] ${summary}`, detail);
      return;
    }
    await this.fetcher(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ summary, detail }), signal: AbortSignal.timeout(10_000) });
  }
}
