import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** N-113: every Slither mark in the contracts names its detector, gives a reason, and is listed in SECURITY.md */
test("each slither-disable mark is per statement, has a reason, and is triaged in SECURITY.md", () => {
  const root = join(import.meta.dir, "..");
  const dir = join(root, "contracts", "src");
  const security = readFileSync(join(root, "SECURITY.md"), "utf8");
  const marks: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sol")))
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.includes("slither-disable")) continue;
      // per statement only: no file- or range-wide switches, no "all"
      expect(line).toMatch(/^\s*\/\/ slither-disable-next-line [a-z-]+(,[a-z-]+)* -- \S.+$/);
      expect(line).not.toMatch(/slither-disable-next-line all\b/);
      for (const d of line.match(/next-line ([a-z,-]+)/)![1]!.split(",")) {
        expect(security).toMatch(new RegExp(`\\b${f.replace(".sol", "")}\\b[^\\n]*\\|[^\\n]*${d}`));
      }
      marks.push(f);
    }
  expect(marks.length).toBe(Number(/The marked statements \((\d+)\)/.exec(security)![1]));
  // detectors stay on in the config
  expect(readFileSync(join(root, "contracts", "slither.config.json"), "utf8")).not.toContain("detectors_to_exclude");
});
