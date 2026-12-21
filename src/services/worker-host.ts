import { hostname } from "node:os";

/**
 * One worker per chain, on its server only (2026-12-21: a forgotten worker on the Mac ran next to the server's,
 * with the same keys). A worker for a public chain starts only on the machine named in CLUBORA_WORKER_HOST, which
 * deploy/cofer/up.sh writes into the server's settings; anywhere else (the Mac) it refuses before it opens Redis,
 * a key or a connection. A local test chain (31337) needs nothing.
 */
export function workerHostProblem(env: Record<string, string | undefined>, host: string): string | undefined {
  const chainId = Number(env.ELYSIUM_CHAIN_ID ?? 99801);
  if (chainId === 31337) return undefined;
  const want = (env.CLUBORA_WORKER_HOST ?? "").trim();
  if (!want) return `the worker for chain ${chainId} runs only on its server (CLUBORA_WORKER_HOST is not set here, on ${host}); nothing was started`;
  if (want !== host) return `the worker for chain ${chainId} runs only on ${want}, and this is ${host}; nothing was started`;
  return undefined;
}

export function assertWorkerHost(env: Record<string, string | undefined> = process.env, host = hostname()): void {
  const p = workerHostProblem(env, host);
  if (p) {
    console.error(`STOP: ${p}`);
    process.exit(1);
  }
}
