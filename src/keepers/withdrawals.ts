import { encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { liquidityPoolAbi } from "../chain/abi.ts";
import type { KV } from "../infra/kv.ts";
import type { TxSender } from "../chain/sender.ts";

/**
 * Withdrawal keeper (L-13, N-113, N-135, N-136): a pool withdrawal requested while a live-result window or
 * a match lock holds exposure is queued on chain (WithdrawQueued). It settles once a withdrawal made at
 * that moment would be paid at once (no such window or lock), and anyone may call processWithdraw; this
 * pass does it, so a queued withdrawal pays out without the LP coming back. Every pass (with the window
 * keeper, every 10 s) reads the open requests from the first one not yet done, skipping those not
 * ready and going on past them (N-136), and sends processWithdraw for each ready one on its own, so one
 * that fails (for example an owner the USDC contract refuses to pay) never stops the others (L-33). A
 * refused or reverted send is retried on the next pass. The first request not yet done is kept in
 * Redis, so a pass reads only the requests still open.
 */
export const WITHDRAW_CURSOR_KEY = "clubora:withdrawals:next";
/** ready requests sent per pass at most (the rest go on the next passes) */
export const WITHDRAW_SCAN_PER_PASS = 64;
/** open requests read per pass at most, ready or not (a pass stays short) */
export const WITHDRAW_READS_PER_PASS = 256;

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
  let i = cursor;
  for (let reads = 0; i < count && reads < WITHDRAW_READS_PER_PASS && ready.length < WITHDRAW_SCAN_PER_PASS; i++) {
    const [, , , done] = await read<readonly [Address, bigint, bigint, boolean, bigint]>("requests", [BigInt(i)]);
    if (done) continue;
    reads++;
    if (firstOpen < 0) firstOpen = i;
    // a request not ready is skipped, never a wall: the scan goes on past it (N-136)
    if (await read<boolean>("withdrawReady", [BigInt(i)])) ready.push(BigInt(i));
    else waiting.push(String(i));
  }
  // every request before the first open one is done: the next pass starts there
  cursor = firstOpen >= 0 ? firstOpen : i;
  await d.kv.set(WITHDRAW_CURSOR_KEY, String(cursor));
  if (!ready.length) return { paid, waiting, failed };
  if (d.dryRun || !d.sender) return { paid: ready.map(String), waiting, failed };
  // one send per request: a request refused at gas estimation fails alone (L-33)
  const sent: { id: bigint; hash: Hex }[] = [];
  for (const id of ready) {
    try {
      const [r] = await d.sender.sendMany([{ to: d.pool, data: encodeFunctionData({ abi: liquidityPoolAbi, functionName: "processWithdraw", args: [id] }) }]);
      if (!r || "error" in r) throw new Error(r?.error ?? "not sent");
      sent.push({ id, hash: r.hash as Hex });
    } catch (e) {
      log(`[withdrawals] request ${id}: ${(e as Error).message.split("\n")[0]}; sent again next pass`);
      failed.push(String(id));
    }
  }
  await Promise.all(
    sent.map(async ({ id, hash }) => {
      try {
        const rc = await d.publicClient.waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: 120_000 });
        if (rc.status !== "success") throw new Error(`processWithdraw reverted (${hash})`);
        paid.push(String(id));
      } catch (e) {
        log(`[withdrawals] request ${id}: ${(e as Error).message.split("\n")[0]}; sent again next pass`);
        failed.push(String(id));
      }
    }),
  );
  paid.sort((a, b) => Number(a) - Number(b));
  failed.sort((a, b) => Number(a) - Number(b));
  return { paid, waiting, failed };
}
