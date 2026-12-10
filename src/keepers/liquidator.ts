import type { Address, PublicClient, WalletClient } from "viem";
import { perpEngineAbi } from "../chain/abi.ts";
import type { ElysiumIndexer } from "../indexer/elysium.ts";

/**
 * liquidator keepers (B§1, B§7): scan indexed open positions and call `liquidate` on any that
 * the engine reports liquidatable. Anyone may liquidate; the keeper receives the 1% bounty. The
 * keeper wallet key comes from the env file (LIQUIDATOR_KEY). Several keepers can run at once:
 * a lost race simply reverts with NotLiquidatable / Unknown.
 */
export interface LiquidatorDeps {
  indexer: Pick<ElysiumIndexer, "openPositions">;
  publicClient: Pick<PublicClient, "readContract" | "waitForTransactionReceipt">;
  wallet?: WalletClient;
  engine: Address;
  dryRun: boolean;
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
      const hash = await d.wallet!.writeContract({ address: d.engine, abi: perpEngineAbi, functionName: "liquidate", args: [id], chain: null, account: d.wallet!.account! });
      await d.publicClient.waitForTransactionReceipt({ hash });
      liquidated.push(p.posId);
    } catch (e) {
      console.error(`[liquidator] ${p.posId}: ${(e as Error).message}`);
      failed.push(p.posId);
    }
  }
  return { checked: positions.length, liquidated, failed };
}
