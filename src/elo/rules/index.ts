import type { SportRule } from "../engine.ts";
import type { Sport } from "../../spec/params.ts";
import { footballRule } from "./football.ts";
import { nflDelta, nbaDelta } from "../us.ts";
import { tennisDelta } from "../tennis.ts";
import { cricketDelta } from "../cricket.ts";

const pair = (sport: Sport, fn: (h: number, a: number, r: any) => { home: number; away: number } | null): SportRule => ({
  sport,
  snapshot: (book, _fx, h, a) => ({ [h]: book.get(h), [a]: book.get(a) }),
  delta(snap, _fx, h, a, r) {
    const d = fn(snap[h]!, snap[a]!, r);
    return d ? { [h]: d.home, [a]: d.away } : null;
  },
});

export const nflRule = pair("nfl", nflDelta);
export const nbaRule = pair("nba", nbaDelta);
export const cricketRule = pair("cri", cricketDelta);

/** tennis surface ladder series id: <playerId>@<surface> (not priced, N-029) */
export const surfaceSeries = (playerId: string, surface: string) => `${playerId}@${surface}`;
export const surfaceOf = (comp: string) => comp.split("-")[1] ?? "hard"; // atp-clay → clay

export const tennisRule: SportRule = {
  sport: "ten",
  snapshot(book, fx, h, a) {
    const sf = surfaceOf(fx.comp);
    return {
      [h]: book.get(h),
      [a]: book.get(a),
      [surfaceSeries(h, sf)]: book.get(surfaceSeries(h, sf)),
      [surfaceSeries(a, sf)]: book.get(surfaceSeries(a, sf)),
      "n:home": book.matchCount(h),
      "n:away": book.matchCount(a),
    };
  },
  delta(snap, fx, h, a, r) {
    const sf = surfaceOf(fx.comp);
    const [hs, as_] = [surfaceSeries(h, sf), surfaceSeries(a, sf)];
    const d = tennisDelta(
      { homeOverall: snap[h]!, homeSurface: snap[hs]!, awayOverall: snap[a]!, awaySurface: snap[as_]!, homeN: snap["n:home"]!, awayN: snap["n:away"]! },
      r,
    );
    if (!d) return null;
    return { [h]: d.home, [a]: d.away, [hs]: d.home, [as_]: d.away };
  },
  countedSeries: (h, a) => [h, a],
};

export const RULES = { fb: footballRule, nfl: nflRule, nba: nbaRule, ten: tennisRule, cri: cricketRule } satisfies Record<Sport, SportRule>;
