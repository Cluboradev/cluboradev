import { decodeEventLog, encodeFunctionData, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { KV } from "../infra/kv.ts";
import type { TxSender } from "../chain/sender.ts";

/**
 * Fee routing keeper (Overview "Token: Fee routing": "our net fees are split 80 / 10 / 5 / 5";
 * N-077: Tier-2 opening fees arrive at the FeeRouter directly, which splits all the USDC it holds). PerpEngine pays every opening fee to the FeeRouter; nothing moved it on, so the
 * split never happened. Once a day this pass calls FeeRouter.distribute() (callable by anyone) from
 * the window keeper's wallet, when the router holds USDC. The day is kept in Redis, so a restart
 * does not send twice.
 */
export const feeRouterAbi = parseAbi([
  "function distribute() returns (uint256 total)",
  "event Distributed(uint256 total, uint256 operations, uint256 treasury, uint256 rebates, uint256 buyback)",
]);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
export const FEE_ROUTING_DAY_KEY = "clubora:fees:routed-day";
/** the time of day (UTC) the daily call is made; a setting */
export const FEE_ROUTING_HOUR_UTC = Number(process.env.FEE_ROUTING_HOUR_UTC ?? 0);

export interface Routed {
  hash: Hex;
  total: bigint;
  operations: bigint;
  treasury: bigint;
  rebates: bigint;
  buyback: bigint;
}

export async function feeRoutingPass(d: {
  kv: KV;
  publicClient: Pick<PublicClient, "readContract" | "waitForTransactionReceipt">;
  sender?: Pick<TxSender, "send">;
  router: Address;
  usdc: Address;
  dryRun: boolean;
  now?: Date;
  /** send even if today's call is done (the operator's one-off run) */
  force?: boolean;
}): Promise<{ status: "done-today" | "too-early" | "empty" | "dry-run" | "sent"; balance?: bigint; routed?: Routed }> {
  const now = d.now ?? new Date();
  const day = now.toISOString().slice(0, 10);
  if (!d.force) {
    if ((await d.kv.get(FEE_ROUTING_DAY_KEY)) === day) return { status: "done-today" };
    if (now.getUTCHours() < FEE_ROUTING_HOUR_UTC) return { status: "too-early" };
  }
  const balance = (await d.publicClient.readContract({ address: d.usdc, abi: erc20, functionName: "balanceOf", args: [d.router] })) as bigint;
  if (balance === 0n) {
    await d.kv.set(FEE_ROUTING_DAY_KEY, day);
    return { status: "empty", balance };
  }
  if (d.dryRun || !d.sender) return { status: "dry-run", balance };
  const hash = await d.sender.send({ to: d.router, data: encodeFunctionData({ abi: feeRouterAbi, functionName: "distribute" }) });
  const rc = await d.publicClient.waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: 120_000 });
  if (rc.status !== "success") throw new Error(`FeeRouter.distribute reverted (${hash})`);
  await d.kv.set(FEE_ROUTING_DAY_KEY, day);
  const log = rc.logs.find((l) => l.address.toLowerCase() === d.router.toLowerCase());
  const ev = log ? decodeEventLog({ abi: feeRouterAbi, data: log.data, topics: log.topics }) : undefined;
  const a = (ev?.args ?? {}) as { total?: bigint; operations?: bigint; treasury?: bigint; rebates?: bigint; buyback?: bigint };
  return { status: "sent", balance, routed: { hash, total: a.total ?? balance, operations: a.operations ?? 0n, treasury: a.treasury ?? 0n, rebates: a.rebates ?? 0n, buyback: a.buyback ?? 0n } };
}
