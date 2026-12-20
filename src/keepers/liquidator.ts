import { encodeFunctionData, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import type { TxSender } from "../chain/sender.ts";
import { perpEngineAbi, clubOracleAbi } from "../chain/abi.ts";
import type { ElysiumIndexer } from "../indexer/elysium.ts";

/**
 * liquidator keepers (B§1, B§7): scan indexed open positions and call `liquidate` on any that
 * the engine reports liquidatable. Anyone may liquidate; the keeper receives the 1% bounty. The
 * keeper wallet key comes from the env file (LIQUIDATOR_KEY). Several keepers can run at once:
 * a lost race simply reverts with NotLiquidatable / Unknown.
 */
export interface LiquidatorDeps {
  indexer: Pick<ElysiumIndexer, "openPositions">;
  /** ClubOracle: queued closes are settled only once their club's match lock is over (N-091) */
  oracle?: Address;
  publicClient: Pick<PublicClient, "readContract" | "waitForTransactionReceipt">;
  wallet?: WalletClient;
  /** the keeper wallet's one sender (N-106); without it, the wallet client sends */
  sender?: Pick<TxSender, "send">;
  engine: Address;
  dryRun: boolean;
}

/**
 * Queued closes (N-091): a close asked for while its club was locked waits on chain; once the lock
 * is over anyone may settle it at the post-result price. The keeper settles every one it can.
 */
export async function settlePass(d: LiquidatorDeps): Promise<{ settled: string[]; waiting: string[]; failed: string[] }> {
  const ids = (await d.publicClient.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "pendingCloses" })) as bigint[];
  const settled: string[] = [];
  const waiting: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    const pos = (await d.publicClient.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "positions", args: [id] })) as readonly [Address, Hex, boolean, bigint, bigint, bigint, bigint];
    const locked = d.oracle ? ((await d.publicClient.readContract({ address: d.oracle, abi: clubOracleAbi, functionName: "locked", args: [pos[1]] })) as boolean) : false;
    if (locked) {
      waiting.push(String(id));
      continue;
    }
    if (d.dryRun) {
      settled.push(String(id));
      continue;
    }
    try {
      const hash = await sendEngine(d, "settle", id);
      await d.publicClient.waitForTransactionReceipt({ hash });
      settled.push(String(id));
    } catch (e) {
      console.error(`[settle] ${id}: ${(e as Error).message.split("\n")[0]}`);
      failed.push(String(id));
    }
  }
  return { settled, waiting, failed };
}

export async function liquidationPass(d: LiquidatorDeps): Promise<{ checked: number; liquidated: string[]; failed: string[] }> {
  const positions = await d.indexer.openPositions();
  const liquidated: string[] = [];
  const failed: string[] = [];
  for (const p of positions) {
    const id = BigInt(p.posId);
    const can = (await d.publicClient.readContract({ address: d.engine, abi: perpEngineAbi, functionName: "isLiquidatable", args: [id] })) as boolean;
    if (!can) continue;
    if (d.dryRun) {
      liquidated.push(p.posId);
      continue;
    }
    try {
      const hash = await sendEngine(d, "liquidate", id);
      await d.publicClient.waitForTransactionReceipt({ hash });
      liquidated.push(p.posId);
    } catch (e) {
      console.error(`[liquidator] ${p.posId}: ${(e as Error).message}`);
      failed.push(p.posId);
    }
  }
  return { checked: positions.length, liquidated, failed };
}

async function sendEngine(d: LiquidatorDeps, functionName: "settle" | "liquidate", id: bigint): Promise<Hex> {
  if (d.sender) return d.sender.send({ to: d.engine, abi: perpEngineAbi, data: encodeFunctionData({ abi: perpEngineAbi, functionName, args: [id] }) });
  return d.wallet!.writeContract({ address: d.engine, abi: perpEngineAbi, functionName, args: [id], chain: null, account: d.wallet!.account! });
}
