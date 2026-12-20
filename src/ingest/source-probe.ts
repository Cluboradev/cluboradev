/** per competition: results, how many each source reported, and the fixtures with fewer than 3 sources (B§3) */
export function sourceCounts(fixtureIds: string[], seen: { fixtureId: string; source: string }[]) {
  const out: Record<string, { matches: number; bySource: Record<string, number>; under3: string[] }> = {};
  for (const id of fixtureIds) {
    const comp = id.split(":").slice(0, 2).join(":");
    const o = (out[comp] ??= { matches: 0, bySource: {}, under3: [] });
    o.matches++;
    const srcs = new Set(seen.filter((s) => s.fixtureId === id).map((s) => s.source));
    for (const s of srcs) o.bySource[s] = (o.bySource[s] ?? 0) + 1;
    if (srcs.size < 3) o.under3.push(`${id.split(":").slice(3).join(" v ")} (${[...srcs].join("+") || "none"})`);
  }
  return out;
}
