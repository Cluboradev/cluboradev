import { encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { liquidityPoolAbi } from "../chain/abi.ts";
import type { KV } from "../infra/kv.ts";
import { onchainClubId } from "../markets/catalog.ts";
import type { TxSender } from "../chain/sender.ts";

/**
 * Window keeper (B§7, N-106): full time opens the pool's live-result window for both clubs. Each
 * openWindow is queued in Redis first and sent by the keeper's one sender; it leaves the queue
 * only when its receipt says it landed. A send that is refused or reverts stays queued and is sent
 * again on the next pass (every 10 s), so a restart or an RPC error loses none. A window whose end
 * time is too close to open usefully is dropped with an error line (LiquidityPool refuses an end
 * time in the past).
 */
export const WINDOWS_KEY = "clubora:windows:pending";
/** a queued window is still sent while at least this long is left before its end time */
export const WINDOW_MIN_LEFT_S = 30;

export interface QueuedWindow {
  clubId: string;
  fixtureId: string;
  endsAt: number;
  /** the last openWindow sent for it, checked before it is sent again (never twice) */
  hash?: Hex;
}

export async function queueWindows(kv: KV, fixtureId: string, clubIds: string[], endsAt: number) {
  for (const clubId of clubIds) await kv.hset(WINDOWS_KEY, `${clubId}|${fixtureId}`, JSON.stringify({ clubId, fixtureId, endsAt } satisfies QueuedWindow));
}

export async function windowPass(d: {
  kv: KV;
  sender?: Pick<TxSender, "sendMany">;
  /** gas for one transaction (× 1.5 is added by the caller's estimate) */
  estimate: (tx: { to: Address; data: Hex }) => Promise<bigint>;
  publicClient: Pick<PublicClient, "waitForTransactionReceipt" | "getTransactionReceipt" | "getTransaction">;
  pool: Address;
  nowS: number;
  dryRun: boolean;
  log?: (m: string) => void;
}): Promise<{ opened: string[]; failed: string[]; dropped: string[] }> {
  const log = d.log ?? ((m: string) => console.error(m));
  const all = Object.entries(await d.kv.hgetall(WINDOWS_KEY)).map(([k, v]) => [k, JSON.parse(v) as QueuedWindow] as const);
  const opened: string[] = [];
  const failed: string[] = [];
  const dropped: string[] = [];
  const todo: (readonly [string, QueuedWindow])[] = [];
  for (const [k, w] of all) {
    if (w.endsAt - d.nowS < WINDOW_MIN_LEFT_S) {
      log(`[window-keeper] ${w.clubId} (${w.fixtureId}): dropped, its window ended before it could open`);
      await d.kv.hdel(WINDOWS_KEY, k);
      dropped.push(w.clubId);
      continue;
    }
    if (w.hash && !d.dryRun) {
      // sent before: landed, still in flight, or gone (then it is sent again)
      const rc = await d.publicClient.getTransactionReceipt({ hash: w.hash }).catch(() => null);
      if (rc?.status === "success") {
        await d.kv.hdel(WINDOWS_KEY, k);
        opened.push(w.clubId);
        continue;
      }
      if (!rc && (await d.publicClient.getTransaction({ hash: w.hash }).catch(() => null))) continue;
    }
    todo.push([k, w]);
  }
  if (!todo.length) return { opened, failed, dropped };
  if (d.dryRun || !d.sender) {
    for (const [k, w] of todo) (await d.kv.hdel(WINDOWS_KEY, k), opened.push(w.clubId));
    return { opened, failed, dropped };
  }
  // gas per window first: one that would revert is reported and kept, the others still go out
  const txs = todo.map(([, w]) => ({ to: d.pool, data: encodeFunctionData({ abi: liquidityPoolAbi, functionName: "openWindow", args: [onchainClubId(w.clubId), BigInt(w.endsAt)] }) }));
  const gas = await Promise.all(txs.map((t) => d.estimate(t).then((g) => ({ g }), (e) => ({ e: (e as Error).message.split("\n")[0] ?? "gas estimate failed" }))));
  const ready = txs.flatMap((t, i) => ("g" in gas[i]! ? [{ ...t, gas: gas[i]!.g }] : []));
  // the pool tracks at most 128 windows (N-114): when full, prune the closed ones first; the refused
  // windows stay queued and go out next pass
  let pruneSent: { hash?: string; error?: string } | undefined;
  if (gas.some((x) => "e" in x && (x.e.includes("TooManyWindows") || x.e.includes("0xd9e25c87")))) {
    const prune = { to: d.pool, data: encodeFunctionData({ abi: liquidityPoolAbi, functionName: "prune", args: [128n] }) };
    try {
      pruneSent = (await d.sender.sendMany([{ ...prune, gas: await d.estimate(prune) }]))[0] as { hash?: string; error?: string };
      log(`[window-keeper] window list full: prune(128) sent${pruneSent?.hash ? ` (${pruneSent.hash})` : `: ${pruneSent?.error}`}`);
    } catch (e) {
      log(`[window-keeper] window list full; prune(128) failed: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  const sentRes = ready.length ? await d.sender.sendMany(ready) : [];
  let j = 0;
  const res = gas.map((x) => ("g" in x ? sentRes[j++]! : { error: x.e }));
  await Promise.all(
    todo.map(async ([k, w], i) => {
      const r = res[i]!;
      try {
        if ("error" in r) throw new Error(r.error);
        await d.kv.hset(WINDOWS_KEY, k, JSON.stringify({ ...w, hash: r.hash }));
        const rc = await d.publicClient.waitForTransactionReceipt({ hash: r.hash as Hex, pollingInterval: 1_000, timeout: 120_000 });
        if (rc.status !== "success") throw new Error(`openWindow reverted (${r.hash})`);
        await d.kv.hdel(WINDOWS_KEY, k);
        opened.push(w.clubId);
      } catch (e) {
        log(`[window-keeper] ${w.clubId} (${w.fixtureId}): ${(e as Error).message.split("\n")[0]}; queued, sent again next pass`);
        failed.push(w.clubId);
      }
    }),
  );
  return { opened, failed, dropped };
}
