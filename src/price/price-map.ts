import { PRICE, type Sport } from "../spec/params.ts";

/** B§5: FormPrice = 100 · exp((R − 1500) / S_sport) */
export function formPrice(rating: number, scale: number): number {
  return PRICE.base * Math.exp((rating - PRICE.center) / scale);
}

/**
 * B§5 per-update clamp ±15%: the published price moves at most 15% from the last published
 * price toward the true price. Repeated pushes converge to the true value (N-012).
 */
export function clampStep(lastPublished: number | null | undefined, truePx: number): number {
  if (lastPublished == null || !(lastPublished > 0)) return truePx;
  const lo = lastPublished * (1 - PRICE.perUpdateClamp);
  const hi = lastPublished * (1 + PRICE.perUpdateClamp);
  return Math.min(hi, Math.max(lo, truePx));
}

/** Number of pushes needed for the clamped price to reach the true value. */
export function stepsToConverge(lastPublished: number, truePx: number): number {
  let px = lastPublished;
  let n = 0;
  while (px !== truePx) {
    px = clampStep(px, truePx);
    n++;
    if (n > 10_000) throw new Error("clamp did not converge");
  }
  return n;
}

/**
 * B§5 "Fixed per season. S values are published in the methodology and only change at season
 * boundaries, with 14 days' notice." A schedule entry takes effect at a season start and must
 * have been announced at least 14 days earlier.
 */
export interface ScaleChange {
  sport: Sport;
  scale: number;
  effectiveAt: Date; // a season boundary
  announcedAt: Date;
}

const DAY_MS = 86_400_000;

export class ScaleSchedule {
  private changes: ScaleChange[] = [];

  constructor(private seasonStarts: (sport: Sport) => Date[]) {}

  /** Throws if the change breaks the spec rules. */
  schedule(c: ScaleChange): void {
    if (!(c.scale > 0)) throw new Error("scale must be positive");
    const boundary = this.seasonStarts(c.sport).some((d) => d.getTime() === c.effectiveAt.getTime());
    if (!boundary) throw new Error("S may only change at a season boundary");
    if (c.effectiveAt.getTime() - c.announcedAt.getTime() < PRICE.scaleChangeNoticeDays * DAY_MS)
      throw new Error(`S change needs ${PRICE.scaleChangeNoticeDays} days' notice`);
    this.changes.push(c);
    this.changes.sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime());
  }

  scaleAt(sport: Sport, at: Date): number {
    let s = PRICE.scale[sport];
    for (const c of this.changes) if (c.sport === sport && c.effectiveAt <= at) s = c.scale;
    return s;
  }

  /** Published changes (for the methodology endpoint). */
  list(sport?: Sport): ScaleChange[] {
    return this.changes.filter((c) => !sport || c.sport === sport);
  }
}
