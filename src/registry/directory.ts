import type { ClubDirectory } from "../ingest/matcher.ts";
import { FbNameResolver, fbClubId } from "./fb.ts";
import { looseKey, slugify } from "./names.ts";
import { clubId } from "../domain/fixture-id.ts";
import { tennisPlayerSlug, tennisNameKeys } from "./ten.ts";
import { NFL_TEAMS, NBA_TEAMS } from "./us.ts";
import { CRI_TEAMS, IPL_DEFUNCT } from "./cri.ts";

/**
 * Resolves source team names to club ids. Football: registry + football-data names + aliases,
 * then Champions League opponents outside the five leagues (shadow clubs, N-010).
 */
export class Directory implements ClubDirectory {
  private fb: FbNameResolver;
  private shadow = new Map<string, string>(); // looseKey → club id
  private extra = new Map<string, Map<string, string>>(); // sport → looseKey → club id

  constructor(fdNames: Iterable<string>, shadow: Map<string, string> = new Map()) {
    this.fb = new FbNameResolver(fdNames);
    for (const [slug, name] of shadow) this.shadow.set(looseKey(name), clubId("fb", slug));
  }

  /** register names for other sports (M2) */
  add(sport: string, name: string, id: string) {
    if (!this.extra.has(sport)) this.extra.set(sport, new Map());
    this.extra.get(sport)!.set(looseKey(name), id);
  }

  private tennis = new Set<string>(); // known player slugs

  private tennisSurname = new Map<string, string | null>(); // "<tour>-<surname>" → slug, null if ambiguous

  addTennis(slug: string) {
    this.tennis.add(slug);
    const key = slug.replace(/-[a-z0-9]$/, "");
    this.tennisSurname.set(key, this.tennisSurname.has(key) && this.tennisSurname.get(key) !== slug ? null : slug);
  }

  resolve(sport: string, name: string): string | undefined {
    if (sport === "ten") {
      // "<tour>|<name>": seeding form "Sinner J." or display form "Jannik Sinner" / "Wang Xiyu"
      const [tour, n] = name.includes("|") ? (name.split("|") as [string, string]) : ["atp", name];
      const cands = /\.$/.test(n.trim()) ? [tennisPlayerSlug(tour, n)] : tennisNameKeys(tour, n);
      const hit = cands.find((c) => this.tennis.has(c));
      if (hit) return clubId("ten", hit);
      // surname only (TheSportsDB): unique within the tour
      const bySurname = this.tennisSurname.get(`${tour}-${slugify(n)}`);
      return bySurname ? clubId("ten", bySurname) : undefined;
    }
    if (sport === "fb") {
      const fd = this.fb.resolve(name);
      if (fd) return fbClubId(fd);
      return this.shadow.get(looseKey(name));
    }
    return this.extra.get(sport)?.get(looseKey(name));
  }
}

/** Directory with every sport's names (football history, US teams, cricket teams, tennis players). */
export function buildDirectory(fb: { fdNames: Iterable<string>; shadow: Map<string, string> }, tennisSlugs: Iterable<string> = []): Directory {
  const d = new Directory(fb.fdNames, fb.shadow);
  for (const [sport, teams] of [["nfl", NFL_TEAMS], ["nba", NBA_TEAMS]] as const)
    for (const t of teams) for (const n of [t.name, ...(t.aliases ?? []), ...t.codes]) d.add(sport, n, clubId(sport, t.slug));
  for (const t of CRI_TEAMS) for (const n of [t.name, ...(t.aliases ?? [])]) d.add("cri", n, clubId("cri", t.slug));
  for (const [n, slug] of Object.entries(IPL_DEFUNCT)) d.add("cri", n, clubId("cri", slug));
  for (const s of tennisSlugs) d.addTennis(s);
  return d;
}
