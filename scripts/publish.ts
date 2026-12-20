import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { checkedFile, isToolName, lintText, readAllow, allowed, why } from "../tools/banned-words.ts";

/// Publishes the public copy of Clubora to the public repo (remote "public": Cluboradev/cluboradev), from the private
/// repo (origin: Cluboradev/cluboradev-private). The owner runs it by hand (playbook 07b).
///   bun scripts/publish.ts            prepare and check only: export, checks, the exact file list; touches no remote
///   bun scripts/publish.ts --push     the same, then commit to the public repo's own history and push (owner only)
///   bun scripts/publish.ts --worktree --list   preview only: the working tree (tracked and new, not ignored) instead
///                                     of HEAD, to see what a publish would push after the next commit; never with --push
///   --list                            print every exported file (default: a count per folder)
///   --private                         also print every tracked file that stays private
/// Steps:
/// 1. Export the committed tree at HEAD (never uncommitted work) into a temp folder, minus publish-exclude.txt.
/// 2. Refuse if any excluded path is still there, if any file matches a secret pattern, if any file names a writing
///    tool, or if the words check (tools/banned-words.ts: the one full list, with its allow file) finds anything.
/// 3. With --push: clone the public repo into a temp folder, replace its files with the export, commit as the
///    project's author (Cluboradev) on the public repo's own history (no private history, ever), and push its main
///    branch. Never forced.

const ROOT = resolve(import.meta.dir, "..");
export const AUTHOR = "Cluboradev";
/// The public README: exported as README.md in place of the private one.
export const PUBLIC_README = "README.public.md";
const sh = (cmd: string[], cwd = ROOT, env?: Record<string, string>) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: env ? { ...process.env, ...env } : undefined });
  if (r.exitCode !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${r.stderr.toString().split("\n")[0]}`);
  return r.stdout.toString();
};

export function excludes(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

export const excluded = (path: string, rules: string[]) => rules.some((r) => (r.endsWith("/") ? path.startsWith(r) : path === r));

/// Secret patterns: refused anywhere in the export (keys, tokens, mnemonics, keystores, env files).
export const SECRET_PATTERNS: { what: string; re: RegExp }[] = [
  { what: "a PEM private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { what: "a GitHub token", re: /\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { what: "a Telegram bot token", re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { what: "a labelled private key", re: /(private[_ ]?key|secret[_ ]?key|PRIVATE_KEY)\s*[:=]\s*["']?(0x)?[0-9a-fA-F]{64}\b/i },
  { what: "a raw 32-byte key assigned to a *_KEY variable", re: /\b[A-Z0-9_]*_KEY\s*[:=]\s*["']?0x[0-9a-fA-F]{64}\b/ },
  { what: "a mnemonic", re: /\b(mnemonic|seed phrase)\s*[:=]\s*["']?([a-z]+\s+){11,23}[a-z]+/i },
  { what: "an encrypted keystore", re: /"ciphertext"\s*:\s*"[0-9a-f]{32,}"/ },
  // anvil's first default key, built from halves so this file never contains it whole
  { what: "a well-known anvil key", re: new RegExp(["ac0974bec39a17e36ba4a6b4d238ff94", "4bacb478cbed5efcae784d7bf4f2ff80"].join("")) },
];
const SECRET_FILES = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12)|alerts\.env)$|(^|\/)\.wallets\/|(^|\/)keystores?\//;

export function secretFindings(path: string, text: string): string[] {
  const out: string[] = [];
  if (SECRET_FILES.test(path) && !path.endsWith(".env.example")) out.push(`${path}: a secrets file`);
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) out.push(`${path}: ${p.what}`);
  return out;
}

/// The words check on one exported file: the full list (with the allow file), and writing-tool names always.
export function wordFindings(path: string, text: string, allow = readAllow(ROOT)): string[] {
  const out: string[] = [];
  for (const x of lintText(text)) {
    if (isToolName(x.word)) out.push(`${path}:${x.line}: "${x.match}": ${why(x.word)}`); // never allowed in an export
    else if (checkedFile(path) && !allowed(allow, path, x.word)) out.push(`${path}:${x.line}: "${x.match}": ${why(x.word)}`);
  }
  return out;
}

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p, base) : [relative(base, p)];
  });
}

const isText = (buf: Buffer) => !buf.subarray(0, 8000).includes(0);

export type Prepared = { dir: string; files: string[]; kept: string[]; submodules: { path: string; sha: string }[]; head: string; problems: string[] };

/// Steps 1 and 2: the export and every check. Touches no remote.
export function prepare(fromWorktree = false, root = ROOT, ref = "HEAD"): Prepared {
  const rules = excludes(readFileSync(join(root, "publish-exclude.txt"), "utf8"));
  const head = sh(["git", "rev-parse", "--short", ref], root).trim();
  const tracked = (fromWorktree ? sh(["git", "ls-files", "--cached", "--others", "--exclude-standard"], root) : sh(["git", "ls-tree", "-r", "--name-only", ref], root)).split("\n").filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), "clubora-publish-"));
  const tar = join(dir, "..", `${dir.split("/").pop()}.tar`);
  if (fromWorktree) {
    const subs = new Set(sh(["git", "ls-files", "-s"], root).split("\n").filter((l) => l.startsWith("160000")).map((l) => l.split("\t")[1]));
    for (const f of tracked) {
      if (subs.has(f) || !existsSync(join(root, f)) || statSync(join(root, f)).isDirectory()) continue;
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      cpSync(join(root, f), join(dir, f));
    }
  } else {
    sh(["git", "archive", "--format=tar", "-o", tar, ref], root);
    sh(["tar", "-xf", tar, "-C", dir], root);
    rmSync(tar, { force: true });
  }
  for (const f of walk(dir)) if (excluded(f, rules)) rmSync(join(dir, f), { force: true });
  for (const r of rules) if (r.endsWith("/")) rmSync(join(dir, r), { recursive: true, force: true });
  // the public repo has its own README: README.public.md in the private tree is exported as README.md (the private
  // README.md stays private)
  if (existsSync(join(dir, PUBLIC_README))) renameSync(join(dir, PUBLIC_README), join(dir, "README.md"));
  const submodules = sh(["git", "ls-tree", "-r", ref], root)
    .split("\n")
    .filter((l) => l.split(/\s+/)[1] === "commit")
    .map((l) => ({ sha: l.split(/\s+/)[2]!, path: l.split("\t")[1]! }));
  const files = walk(dir).sort();
  const kept = tracked.filter((f) => excluded(f, rules) || (f === "README.md" && tracked.includes(PUBLIC_README))).sort();
  const problems: string[] = [];
  const allow = readAllow(root);
  for (const f of files) {
    if (excluded(f, rules)) problems.push(`${f}: an excluded path is still in the export`);
    const buf = readFileSync(join(dir, f));
    if (!isText(buf)) continue;
    const text = buf.toString("utf8");
    problems.push(...secretFindings(f, text));
    problems.push(...wordFindings(f, text, allow));
  }
  return { dir, files, kept, submodules, head, problems };
}

/// Commits an export on the public repo's own history (a fresh clone of `url`; no private history, ever) and pushes
/// its main branch, never forced. With `tag` (the release tag at the private HEAD), the public commit gets the same
/// annotated tag, pushed too; a tag already on the public repo is never moved. Returns the public commit, whether
/// anything was pushed, and the tag pushed if any.
export function pushExport(p: Prepared, o: { url: string; message: string; name: string; email: string; env?: Record<string, string>; tag?: string }): { pushed: boolean; commit: string; tagged?: string } {
  const env = { GIT_AUTHOR_NAME: o.name, GIT_AUTHOR_EMAIL: o.email, GIT_COMMITTER_NAME: o.name, GIT_COMMITTER_EMAIL: o.email, GIT_TERMINAL_PROMPT: "0", ...o.env };
  const work = mkdtempSync(join(tmpdir(), "clubora-public-"));
  try {
    sh(["git", "clone", "--quiet", o.url, work], ROOT, env);
    for (const f of readdirSync(work)) if (f !== ".git") rmSync(join(work, f), { recursive: true, force: true });
    cpSync(p.dir, work, { recursive: true });
    sh(["git", "add", "-A"], work);
    for (const s of p.submodules) sh(["git", "update-index", "--add", "--cacheinfo", `160000,${s.sha},${s.path}`], work);
    let pushed = false;
    if (sh(["git", "status", "--porcelain"], work).trim()) {
      sh(["git", "commit", "--quiet", "-m", o.message], work, env);
      sh(["git", "push", "--quiet", "origin", "HEAD:main"], work, env); // never forced
      pushed = true;
    }
    const commit = sh(["git", "rev-parse", "HEAD"], work).trim() || "(empty)";
    if (o.tag && commit !== "(empty)") {
      if (!/^v\d+\.\d+\.\d+[\w.-]*$/.test(o.tag)) throw new Error(`not a release tag: ${o.tag}`);
      if (sh(["git", "ls-remote", "--tags", "origin", `refs/tags/${o.tag}`], work, env).trim()) return { pushed, commit };
      sh(["git", "tag", "-a", o.tag, "-m", `${o.tag} (public export)`], work, env);
      sh(["git", "push", "--quiet", "origin", `refs/tags/${o.tag}`], work, env); // a new tag only, never forced
      return { pushed, commit, tagged: o.tag };
    }
    return { pushed, commit };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/// Step 3 (owner only, with --push): commit the export on the public repo's own history and push.
function push(p: Prepared): void {
  const url = sh(["git", "remote", "get-url", "public"]).trim();
  if (!/^git@github-cluboradev:Cluboradev\/cluboradev\.git$/.test(url)) throw new Error(`remote "public" must be git@github-cluboradev:Cluboradev/cluboradev.git (it is ${url})`);
  const name = sh(["git", "config", "user.name"]).trim();
  const email = sh(["git", "config", "user.email"]).trim();
  if (name !== AUTHOR) throw new Error(`the commit author must be ${AUTHOR} (git config user.name is "${name}")`);
  const when = new Date().toISOString().slice(0, 16).replace("T", " ");
  // the latest release tag in the private history (e.g. v0.1.0-testnet) goes on the public commit too, unless the
  // public repo has it already (it is never moved)
  const tag = Bun.spawnSync(["git", "describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"], { cwd: ROOT }).stdout.toString().trim() || undefined;
  const r = pushExport(p, { url, message: `Publish ${when} UTC`, name, email, tag });
  console.log(r.pushed ? `pushed to ${url} (main)` : "nothing changed since the last publish: nothing pushed");
  if (r.tagged) console.log(`tagged the public commit ${r.commit.slice(0, 7)} as ${r.tagged}`);
}

if (import.meta.main) {
  const doPush = process.argv.includes("--push");
  const fromWorktree = process.argv.includes("--worktree");
  if (doPush && fromWorktree) throw new Error("--worktree is a preview: a publish always exports committed HEAD");
  const p = prepare(fromWorktree);
  const group = (f: string) => (f.includes("/") ? f.split("/").slice(0, 2).join("/") : ".");
  const dirs = new Map<string, number>();
  for (const f of p.files) dirs.set(group(f), (dirs.get(group(f)) ?? 0) + 1);
  console.log(`export of ${fromWorktree ? `the working tree (preview, on top of HEAD ${p.head})` : `private HEAD ${p.head}`}: ${p.files.length} files go public, ${p.kept.length} stay private`);
  writeFileSync(join(p.dir, "..", `${p.dir.split("/").pop()}-files.txt`), p.files.join("\n") + "\n");
  if (process.argv.includes("--list")) for (const f of p.files) console.log(`  ${f}`);
  else for (const [d, n] of [...dirs].sort()) console.log(`  ${String(n).padStart(4)}  ${d}`);
  for (const s of p.submodules) console.log(`  submodule ${s.path} @ ${s.sha.slice(0, 12)}`);
  if (process.argv.includes("--private")) {
    console.log(`\nstays private (${p.kept.length}):`);
    for (const f of p.kept) console.log(`  ${f}`);
  }
  if (p.problems.length) {
    console.log(`\nREFUSED: ${p.problems.length} problem${p.problems.length === 1 ? "" : "s"}`);
    for (const x of p.problems) console.log(`  ${x}`);
    rmSync(p.dir, { recursive: true, force: true });
    process.exit(1);
  }
  console.log("\nchecks: no excluded path, no secret pattern, no writing-tool name, words check clean");
  if (!doPush) {
    console.log("prepared only (no --push): nothing committed, no remote touched");
    rmSync(p.dir, { recursive: true, force: true });
  } else {
    push(p);
    rmSync(p.dir, { recursive: true, force: true });
  }
}
