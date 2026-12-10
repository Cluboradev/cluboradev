/**
 * The words check: one full list everywhere (the shared release list, the writing-tool names, and the
 * spec's own "What we don't say"). Runs on the whole repo (CI, after every change), and on every text
 * the publish script exports.
 *
 * Each list is built from fragments so this file does not flag itself. A use the repo genuinely needs
 * (a Solidity clause, the perp rate the spec names) is named in tools/banned-words-allow.txt with
 * its reason. Nothing is skipped silently.
 *
 *   bun tools/banned-words.ts            check every tracked file; exit 1 on any finding
 */
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const f = (...p: string[]) => p.join("");

/** The shared release list (playbook 11 §2) plus the CLUBORA spec's own words (O "What we don't say"). */
export const BANNED: { word: string; re: RegExp }[] = (
  [
    // shared list
    [f("yi", "eld"), new RegExp(`\\b${f("yi", "eld")}(s|ing)?\\b`, "i")],
    [f("A", "PY"), new RegExp(`\\b${f("a", "py")}\\b`, "i")],
    [f("A", "PR"), new RegExp(`\\b${f("a", "pr")}\\b`, "i")],
    [f("ea", "rn"), new RegExp(`\\b${f("ea", "rn")}(s|ed|ing|ings)?\\b`, "i")],
    [f("ret", "urns"), new RegExp(`\\b${f("ret", "urns")}\\b`, "i")],
    [f("pass", "ive ", "inc", "ome"), new RegExp(`\\b${f("pass", "ive")}\\s+${f("inc", "ome")}\\b`, "i")],
    [f("guar", "anteed"), new RegExp(`\\b${f("guar", "antee")}(d|s)?\\b`, "i")],
    [f("risk-", "free"), new RegExp(`\\b${f("ri", "sk")}[\\s-]*${f("fr", "ee")}\\b`, "i")],
    [f("sa", "fe"), new RegExp(`\\b${f("sa", "fe")}(ly|ty)?\\b`, "i")],
    [f("investment ", "club"), new RegExp(`\\b${f("invest", "ment")}\\s+club\\b`, "i")],
    [f("fu", "nd"), new RegExp(`\\b${f("fu", "nd")}(s|ed|ing)?\\b`, "i")],
    [f("bank ", "account"), new RegExp(`\\b${f("ba", "nk")}\\s+account\\b`, "i")],
    [f("part", "ner"), new RegExp(`\\b${f("part", "ner")}(s|ship|ships|ed)?\\b`, "i")],
    [f("offi", "cial"), new RegExp(`\\b${f("offi", "cial")}(ly)?\\b`, "i")],
    [f("le", "arn"), new RegExp(`\\b${f("le", "arn")}(s|ed|ing)?\\b`, "i")],
    [f("aud", "ited"), new RegExp(`\\b${f("aud", "ited")}\\b`, "i")],
    [f("pro", "fit"), new RegExp(`\\b${f("pro", "fit")}(s|able)?\\b`, "i")],
    [f("perfor", "mance"), new RegExp(`\\b${f("perfor", "mance")}\\b`, "i")],
    [f("inc", "ome"), new RegExp(`\\b${f("inc", "ome")}\\b`, "i")],
    [f("passkey-", "only"), new RegExp(`\\b${f("pass", "key")}[\\s-]only\\b`, "i")],
    // CLUBORA spec: O "What we don't say"
    [f("b", "et"), new RegExp(`\\b${f("b", "et")}(s|ting)?\\b`, "i")],
    [f("win ", "money"), new RegExp(`\\b${f("w", "in")}\\s+${f("mo", "ney")}\\b`, "i")],
  ] as [string, RegExp][]
).map(([word, re]) => ({ word, re }));

/** Never anywhere: names of writing tools or assistants, and attribution lines (playbook 01 §1.4). */
export const TOOL_NAMES: { word: string; re: RegExp }[] = (
  [
    [f("Cla", "ude"), new RegExp(`\\b${f("cla", "ude")}\\b`, "i")],
    [f("Anthr", "opic"), new RegExp(`\\b${f("anthr", "opic")}\\b`, "i")],
    [f("A", "I"), new RegExp(`\\b${f("A", "I")}\\b`)],
    [f("assis", "tant"), new RegExp(`\\b${f("assis", "tant")}\\b`, "i")],
    [f("Chat", "GPT"), new RegExp(`\\b${f("chat", "-?", "gpt")}\\b`, "i")],
    [f("Ope", "nA", "I"), new RegExp(`\\b${f("ope", "n-?a", "i")}\\b`, "i")],
    [f("Co-Auth", "ored-By"), new RegExp(f("co-auth", "ored-by"), "i")],
    [f("Generated", " with"), new RegExp(f("gener", "ated\\s+with"), "i")],
  ] as [string, RegExp][]
).map(([word, re]) => ({ word, re }));

export type Finding = { word: string; match: string; line: number; text: string };

export function lintText(text: string): Finding[] {
  const out: Finding[] = [];
  text.split("\n").forEach((line, i) => {
    for (const b of [...BANNED, ...TOOL_NAMES]) {
      const m = b.re.exec(line);
      if (m) out.push({ word: b.word, match: m[0], line: i + 1, text: line.trim() });
    }
  });
  return out;
}

export const why = (word: string) => (TOOL_NAMES.some((t) => t.word === word) ? "names a writing tool or an attribution line" : `banned word "${word}"`);

/** tools/banned-words-allow.txt: `<path glob> | <word> | <reason>`; a trailing * in the path matches a prefix. */
export type Allow = { path: string; word: string; reason: string };
export function readAllow(root: string): Allow[] {
  const p = join(root, "tools/banned-words-allow.txt");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [path, word, reason] = l.split("|").map((s) => s.trim());
      if (!path || !word || !reason) throw new Error(`allow line needs path | word | reason: ${l}`);
      return { path, word, reason };
    });
}
const pathMatch = (rule: string, path: string) => (rule.endsWith("*") ? path.startsWith(rule.slice(0, -1)) : path === rule);
/** A line `docs/spec/* | * | reason` allows every word in that path (the boss's verbatim documents only). */
export const allowed = (allow: Allow[], path: string, word: string) => allow.some((a) => pathMatch(a.path, path) && (a.word === "*" || a.word.toLowerCase() === word.toLowerCase()));
export const isToolName = (word: string) => TOOL_NAMES.some((t) => t.word === word);

/** Files checked: every text file (data files under data/ are third-party records and are skipped). */
export const checkedFile = (path: string) => /\.(ts|tsx|js|mjs|sol|md|txt|json|toml|yml|yaml|sh|sql)$/.test(path) && !path.startsWith("data/") && !/(^|\/)bun\.lock$/.test(path);

export function checkFiles(root: string, files: string[], allow = readAllow(root)): string[] {
  const out: string[] = [];
  for (const file of files.filter(checkedFile)) {
    const text = readFileSync(join(root, file), "utf8");
    for (const x of lintText(text)) if (!allowed(allow, file, x.word)) out.push(`${file}:${x.line}: "${x.match}": ${why(x.word)}`);
  }
  return out;
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
  const files = Bun.spawnSync(["git", "ls-files"], { cwd: root, stdout: "pipe" }).stdout.toString().split("\n").filter(Boolean);
  const hits = checkFiles(root, files);
  for (const h of hits) console.log(h);
  console.log(hits.length ? `FAIL: ${hits.length} finding${hits.length === 1 ? "" : "s"}` : `words check clean (${files.filter(checkedFile).length} files)`);
  process.exit(hits.length ? 1 : 0);
}
