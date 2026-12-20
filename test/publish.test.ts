import { describe, expect, test } from "bun:test";
import { excluded, excludes, secretFindings, wordFindings, prepare, pushExport } from "../scripts/publish.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { checkFiles } from "../tools/banned-words.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** playbook 07b: the export, the secret scan and the words check refuse what must never go public. */
const ROOT = join(import.meta.dir, "..");
// publishing runs only from the private repo; the public copy has no exclude list and skips these tests
const PRIVATE = existsSync(join(ROOT, "publish-exclude.txt"));
const rules = PRIVATE ? excludes(readFileSync(join(ROOT, "publish-exclude.txt"), "utf8")) : [];
const w = (...p: string[]) => p.join("");

describe.skipIf(!PRIVATE)("publish", () => {
  test("the private paths are excluded", () => {
    for (const p of ["docs/spec/Clubora_Backend.md", "docs/SPEC_NOTES.md", "docs/PROGRESS.md", "docs/SPEC_INVENTORY.md", "docs/TESTNET.md", "queue/01/patch.diff", w("CLA", "UDE.md"), "publish-exclude.txt"]) expect(excluded(p, rules)).toBe(true);
    for (const p of ["src/api/app.ts", "contracts/src/PerpEngine.sol", "docs/DEPLOY.md", "LICENSE", "README.md", "test/api.test.ts"]) expect(excluded(p, rules)).toBe(false);
  });

  test("secret files and patterns are refused (samples built from pieces)", () => {
    expect(secretFindings(".env", "")).toHaveLength(1);
    expect(secretFindings("contracts/.env.46630", "")).toHaveLength(1);
    expect(secretFindings(".wallets/clubora-deployer.addr", "")).toHaveLength(1);
    expect(secretFindings(".env.example", "")).toEqual([]);
    expect(secretFindings("a.ts", w("-----BEGIN ", "PRIVATE KEY-----"))).toHaveLength(1);
    expect(secretFindings("a.ts", `LIQUIDATOR_KEY=0x${"ab".repeat(32)}`).length).toBeGreaterThan(0);
    expect(secretFindings("a.json", `{"crypto":{"${w("cipher", "text")}":"${"0f".repeat(32)}"}}`)).toHaveLength(1);
    expect(secretFindings("a.ts", w("ghp", "_", "A".repeat(36)))).toHaveLength(1);
    expect(secretFindings("a.ts", w("0xac0974bec39a17e36ba4a6b4d238ff94", "4bacb478cbed5efcae784d7bf4f2ff80"))).toHaveLength(1);
  });

  test("words: banned words and writing-tool names are refused; allowed uses pass", () => {
    expect(wordFindings("docs/x.md", w("place a b", "et"), [])).toHaveLength(1);
    expect(wordFindings("src/a.ts", w("// made with Cla", "ude"), [{ path: "src/*", word: "*", reason: "x" }])).toHaveLength(1); // tool names: never allowed
    expect(wordFindings("contracts/src/A.sol", w("function f() external ret", "urns (uint256)"), [{ path: "contracts/*", word: w("ret", "urns"), reason: "Solidity" }])).toEqual([]);
  });

  test("the repo itself passes the words check", () => {
    const files = Bun.spawnSync(["git", "ls-files"], { cwd: ROOT, stdout: "pipe" }).stdout.toString().split("\n").filter(Boolean);
    expect(checkFiles(ROOT, files)).toEqual([]);
  });

  test("a dry export of the working tree is clean and holds no private path", () => {
    const p = prepare(true);
    try {
      expect(p.problems).toEqual([]);
      expect(p.files.some((f) => excluded(f, rules))).toBe(false);
      expect(p.files).toContain("LICENSE");
      expect(p.files.some((f) => f.startsWith("docs/spec/"))).toBe(false);
      // the public README replaces the private one
      expect(p.files).toContain("README.md");
      expect(p.files).not.toContain("README.public.md");
      expect(readFileSync(join(p.dir, "README.md"), "utf8")).toBe(readFileSync(join(ROOT, "README.public.md"), "utf8"));
    } finally {
      rmSync(p.dir, { recursive: true, force: true });
    }
  });

  test("--push puts the private release tag on the public commit, once, never moved (N-111)", () => {
    const base = mkdtempSync(join(tmpdir(), "clubora-pub-test-"));
    try {
      const remote = join(base, "public.git");
      Bun.spawnSync(["git", "init", "--quiet", "--bare", "-b", "main", remote]);
      const dir = join(base, "export");
      mkdirSync(dir);
      writeFileSync(join(dir, "README.md"), "one\n");
      const p = { dir, submodules: [] } as unknown as Parameters<typeof pushExport>[0];
      const o = { url: remote, message: "Publish", name: "Cluboradev", email: "cluboradev@users.noreply.github.com" };
      const a = pushExport(p, { ...o, tag: "v0.1.0-testnet" });
      expect(a.pushed).toBe(true);
      expect(a.tagged).toBe("v0.1.0-testnet");
      const at = (t: string) => Bun.spawnSync(["git", "--git-dir", remote, "rev-parse", `${t}^{commit}`]).stdout.toString().trim();
      expect(at("v0.1.0-testnet")).toBe(a.commit);
      writeFileSync(join(dir, "README.md"), "two\n");
      const b = pushExport(p, { ...o, tag: "v0.1.0-testnet" });
      expect(b.tagged).toBeUndefined(); // already there: not moved
      expect(at("v0.1.0-testnet")).toBe(a.commit);
      expect(() => pushExport(p, { ...o, tag: "main" })).toThrow("not a release tag");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
