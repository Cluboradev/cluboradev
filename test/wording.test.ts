import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { forbiddenHits, NOT_AFFILIATED } from "../src/content/legal.ts";
import { methodology } from "../src/content/methodology.ts";
import { SPORTS } from "../src/spec/params.ts";
import { FB_CLUBS_2026_27 } from "../src/registry/fb.ts";
import { allApiTexts } from "../src/api/texts.ts";

/**
 * O "What we don't say": fails if a forbidden word appears in API text, methodology text or docs
 * (docs/spec excluded: the spec quotes the list itself, N-022).
 */
const ROOT = new URL("..", import.meta.url).pathname;

function docFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return p.endsWith("/spec") ? [] : docFiles(p);
    return /\.(md|txt|json)$/.test(f) ? [p] : [];
  });
}

/** API text: club names and tickers plus every fixed API string. */
async function apiTexts(): Promise<string[]> {
  const out = [NOT_AFFILIATED, ...FB_CLUBS_2026_27.flatMap((c) => [c.name, c.ticker])];
  out.push(...(await allApiTexts()));
  return out;
}

describe("forbidden wording", () => {
  test("the matcher catches the forbidden words and spares look-alikes", () => {
    expect(forbiddenHits("place a Bet now")).toEqual(["Bet"]);
    expect(forbiddenHits("WIN MONEY fast, guaranteed")).toHaveLength(2);
    expect(forbiddenHits("LPs earn a yield")).toHaveLength(2);
    expect(forbiddenHits("Real Betis between rounds; learning")).toEqual([]);
  });

  test("methodology text", () => {
    for (const s of SPORTS) expect(forbiddenHits(JSON.stringify(methodology(s)))).toEqual([]);
  });

  test("API text", async () => {
    for (const t of await apiTexts()) expect({ t, hits: forbiddenHits(t) }).toEqual({ t, hits: [] });
  });

  test("docs", () => {
    const files = [...docFiles(join(ROOT, "docs")), join(ROOT, "README.md")].filter((f) => Bun.file(f).size > 0);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect({ f, hits: forbiddenHits(text) }).toEqual({ f, hits: [] });
    }
  });

  test("not-affiliated text exists and every methodology carries it", () => {
    expect(NOT_AFFILIATED).toContain("not affiliated");
    for (const s of SPORTS) expect(methodology(s).notAffiliated).toBe(NOT_AFFILIATED);
  });
});
