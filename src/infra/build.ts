/** The commit a process runs from (N-099): BUILD_SHA if set (deploys), else git in the checkout. */
export function buildInfo(env: Record<string, string | undefined> = process.env): { sha: string; dirty: boolean } {
  if (env.BUILD_SHA && /^[0-9a-f]{7,40}$/.test(env.BUILD_SHA)) return { sha: env.BUILD_SHA, dirty: env.BUILD_DIRTY === "1" };
  try {
    const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: import.meta.dir }).stdout.toString().trim();
    const dirty = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=no"], { cwd: import.meta.dir }).stdout.toString().trim() !== "";
    return /^[0-9a-f]{40}$/.test(sha) ? { sha, dirty } : { sha: "unknown", dirty: false };
  } catch {
    return { sha: "unknown", dirty: false };
  }
}
