/** Name normalisation shared by every adapter and history loader. */
const DROP = new Set([
  "fc", "cf", "afc", "ac", "as", "ss", "ssc", "sc", "bc", "club", "de", "calcio", "cfc", "rc",
  "sv", "vfb", "vfl", "tsg", "fsv", "bsc", "1", "the", "football", "futbol", "ud", "cd", "sd", "rcd",
  "hotspur", "olympique", "stade", "real", "racing", "1899", "1909", "1893", "1907", "04", "05",
]);

export function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

export function slugify(s: string): string {
  return stripAccents(s)
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Loose key used for alias lookup: accents, punctuation and common club suffixes removed. */
export function looseKey(s: string): string {
  const toks = stripAccents(s)
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/&/g, " and ")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const kept = toks.filter((t) => !DROP.has(t));
  return (kept.length ? kept : toks).join(" ");
}

/** letters NFD does not split ("Bodø" ↔ "Bodo") */
const FOLD: Record<string, string> = { ø: "o", æ: "ae", ß: "ss", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };
/** club-form prefixes some sources add ("FK Bodø/Glimt", "ŠK Slovan Bratislava") */
const DROP_LOOKUP = new Set(["fk", "sk"]);

/**
 * Lookup key for the club directory: looseKey plus folded letters and club-form prefixes, so
 * "Bodo/Glimt", "FK Bodø/Glimt" and "Bodø/Glimt" meet (N-088). Never used for ids: shadowSlug and
 * the seeded history keep looseKey, so no fixture id changes.
 */
export function lookupKey(s: string): string {
  const k = looseKey(s.toLowerCase().replace(/[øæßłđðþı]/g, (c) => FOLD[c] ?? c));
  const toks = k.split(" ");
  const kept = toks.filter((t) => !DROP_LOOKUP.has(t));
  return (kept.length ? kept : toks).join(" ");
}
