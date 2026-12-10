/**
 * O "What we don't say": no club, league or player affiliation; names and short tickers only;
 * "not affiliated" on every page. Every API response carries this text (B§10, N-024).
 */
export const NOT_AFFILIATED =
  "Clubora is not affiliated with, endorsed by or sponsored by any club, league, team, player, tour or governing body. Names are used only to identify the results a market follows.";

/** Words and phrases that must never appear in API, methodology or doc text (O "What we don't say"). */
export const FORBIDDEN_PATTERNS: RegExp[] = [
  /\bbet(s|ting)?\b/i,
  /\bwin money\b/i,
  /\bguaranteed\b/i,
  /\byield(s|ing)?\b/i,
  /\bearn(s|ed|ing|ings)?\b/i,
];

export function forbiddenHits(text: string): string[] {
  return FORBIDDEN_PATTERNS.flatMap((re) => {
    const m = text.match(re);
    return m ? [m[0]] : [];
  });
}
