import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** audit 2026-12-11 (N-111): every package is pinned to the exact version in bun.lock */
test("package.json pins exact versions that match bun.lock", () => {
  const root = join(import.meta.dir, "..");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = readFileSync(join(root, "bun.lock"), "utf8");
  for (const [name, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }) as [string, string][]) {
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock).toContain(`"${name}": ["${name}@${v}"`);
  }
});
