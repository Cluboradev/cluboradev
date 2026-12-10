import type { SportRule } from "../engine.ts";
import { footballDelta } from "../football.ts";

export const footballRule: SportRule = {
  sport: "fb",
  snapshot: (book, _fx, h, a) => ({ [h]: book.get(h), [a]: book.get(a) }),
  delta(snap, fx, h, a, r) {
    const d = footballDelta(fx.comp, snap[h]!, snap[a]!, r);
    return d ? { [h]: d.home, [a]: d.away } : null;
  },
};
