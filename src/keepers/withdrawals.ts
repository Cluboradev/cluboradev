import { encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { liquidityPoolAbi } from "../chain/abi.ts";
import type { KV } from "../infra/kv.ts";
import type { TxSender } from "../chain/sender.ts";

/**
 * Withdrawal keeper (L-13, N-113, N-135): a pool withdrawal requested while a live-result window or
 * a match lock holds exposure is queued on chain (WithdrawQueued). Once every window open and every
 * lock started at the request has ended, anyone may call processWithdraw; this pass does it, so a queued withdrawal pays out without the
 * LP coming back. Every pass (with the window keeper, every 10 s) checks the requests from the
 * first one not yet done, sends processWithdraw for each one that is ready and waits for its
 * receipt. A refused or reverted send is retried on the next pass. The first request not yet done is
 * kept in Redis, so a pass reads only the requests still open.
 */
export const WITHDRAW_CURSOR_KEY = "clubora:withdrawals:next";
/** requests read per pass at most (a pass stays short; the rest are read on the next ones) */
export const WITHDRAW_SCAN_PER_PASS = 64;

type Reader = Pick<PublicClient, "readContract" | "waitForTransactionReceipt">;

export async function withdrawPass(d: {
  kv: KV;
  publicClient: Reader;
  sender?: Pick<TxSender, "sendMany">;
  pool: Address;
  dryRun: boolean;
  log?: (m: string) => void;
}): Promise<{ paid: string[]; waiting: string[]; failed: string[] }> {
  const log = d.log ?? ((m: string) => console.error(m));
  const read = <T>(functionName: "requestCount" | "requests" | "withdrawReady", args?: readonly [bigint]) =>
    d.publicClient.readContract({ address: d.pool, abi: liquidityPoolAbi, functionName, ...(args ? { args } : {}) } as never) as Promise<T>;
  const count = Number(await read<bigint>("requestCount"));
  let cursor = Number((await d.kv.get(WITHDRAW_CURSOR_KEY)) ?? 0);
  const paid: string[] = [];
  const waiting: string[] = [];
  const failed: string[] = [];
  const ready: bigint[] = [];
  let firstOpen = -1;
  for (let i = cursor; i < Math.min(count, cursor + WITHDRAW_SCAN_PER_PASS); i++) {
    const [, , , done] = await read<readonly [Address, bigint, bigint, boolean, bigint]>("requests", [BigInt(i)]);
    if (done) continue;
    if (firstOpen < 0) firstOpen = i;
    if (await read<boolean>("withdrawReady", [BigInt(i)])) ready.push(BigInt(i));
    else waiting.push(String(i));
  }
  // every request before the first open one is done: the next pass starts there
  const scanned = Math.min(count, cursor + WITHDRAW_SCAN_PER_PASS);
  cursor = firstOpen >= 0 ? firstOpen : scanned;
  await d.kv.set(WITHDRAW_CURSOR_KEY, String(cursor));
  if (!ready.length) return { paid, waiting, failed };
  if (d.dryRun || !d.sender) return { paid: ready.map(String), waiting, failed };
  const res = await d.sender.sendMany(ready.map((id) => ({ to: d.pool, data: encodeFunctionData({ abi: liquidityPoolAbi, functionName: "processWithdraw", args: [id] }) })));
  await Promise.all(
    ready.map(async (id, i) => {
      const r = res[i];
      try {
        if (!r || "error" in r) throw new Error(r?.error ?? "not sent");
        const rc = await d.publicClient.waitForTransactionReceipt({ hash: r.hash as Hex, pollingInterval: 1_000, timeout: 120_000 });
        if (rc.status !== "success") throw new Error(`processWithdraw reverted (${r.hash})`);
        paid.push(String(id));
      } catch (e) {
        log(`[withdrawals] request ${id}: ${(e as Error).message.split("\n")[0]}; sent again next pass`);
        failed.push(String(id));
      }
    }),
  );
  return { paid, waiting, failed };
}
