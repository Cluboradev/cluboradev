import type { HyperliquidClient } from "../hl/client.ts";
import type { Hip3Deployment } from "../hip3/config.ts";
import { HIP3 } from "../spec/params.ts";
import { TIER1_BUILDER_FEE } from "../config/index.ts";
import { feePercent, tier1BuilderFee } from "../orders/build.ts";

/**
 * Tier-1 reads (B§1 indexer + API; docs/HIP3.md): the flagship board on Hyperliquid and one wallet's
 * positions on it. Read from Hyperliquid's info endpoint; nothing is signed here.
 */
export class Tier1Reader {
  constructor(
    private client: Pick<HyperliquidClient, "metaAndAssetCtxs" | "clearinghouseState" | "maxBuilderFee">,
    readonly rec: Hip3Deployment | undefined,
  ) {}

  get live() {
    return !!this.rec?.assets.length;
  }
  asset(clubId: string) {
    return this.rec?.assets.find((a) => a.clubId === clubId);
  }

  /** the board: each flagship's dex, asset id, oracle and mark prices, open interest and 24 h volume */
  async status() {
    if (!this.rec || !this.live) return { live: false as const, network: this.rec?.network, maxLeverage: HIP3.maxLeverage, builderFee: TIER1_BUILDER_FEE.percent, markets: [] };
    const ctx = new Map<string, { oraclePx: number; markPx: number; openInterest: number; dayNtlVlm: number }>();
    await Promise.all(
      [...new Set(this.rec.assets.map((a) => a.dex))].map(async (dex) => {
        const [meta, ctxs] = await this.client.metaAndAssetCtxs(dex);
        meta.universe.forEach((u, i) => {
          const c = ctxs[i];
          if (c) ctx.set(u.name, { oraclePx: Number(c.oraclePx), markPx: Number(c.markPx), openInterest: Number(c.openInterest), dayNtlVlm: Number(c.dayNtlVlm) });
        });
      }),
    );
    return {
      live: true as const,
      network: this.rec.network,
      builder: this.rec.builder,
      builderFee: TIER1_BUILDER_FEE.percent,
      maxLeverage: HIP3.maxLeverage,
      markets: this.rec.assets.map((a) => ({ clubId: a.clubId, dex: a.dex, coin: `${a.dex}:${a.coin}`, assetId: a.assetId, szDecimals: a.szDecimals, ...ctx.get(`${a.dex}:${a.coin}`) })),
    };
  }

  /** one wallet: its main perps balance, its positions on every flagship dex and its builder approval */
  async account(wallet: string, discountBps = 0) {
    if (!this.rec || !this.live) return { live: false as const };
    const w = wallet.toLowerCase();
    const dexes = [...new Set(this.rec.assets.map((a) => a.dex))];
    const [main, approved, ...perDex] = await Promise.all([this.client.clearinghouseState(w, ""), this.client.maxBuilderFee(w, this.rec.builder), ...dexes.map((d) => this.client.clearinghouseState(w, d))]);
    const byCoin = new Map(this.rec.assets.map((a) => [`${a.dex}:${a.coin}`, a]));
    const positions = perDex.flatMap((st, i) =>
      st.assetPositions
        .filter((p) => byCoin.has(p.position.coin) && Number(p.position.szi) !== 0)
        .map((p) => ({
          clubId: byCoin.get(p.position.coin)!.clubId,
          dex: dexes[i]!,
          coin: p.position.coin,
          side: Number(p.position.szi) > 0 ? ("long" as const) : ("short" as const),
          size: Math.abs(Number(p.position.szi)),
          entryPx: Number(p.position.entryPx),
          value: Number(p.position.positionValue),
          pnl: Number(p.position.unrealizedPnl),
          margin: Number(p.position.marginUsed),
          liquidationPx: p.position.liquidationPx == null ? null : Number(p.position.liquidationPx),
          leverage: p.position.leverage.value,
        })),
    );
    const fee = tier1BuilderFee(discountBps);
    return {
      live: true as const,
      mainWithdrawable: Number(main.withdrawable),
      dexes: dexes.map((d, i) => ({ dex: d, accountValue: Number(perDex[i]!.marginSummary.accountValue), withdrawable: Number(perDex[i]!.withdrawable) })),
      positions,
      // maxBuilderFee is in tenths of a basis point, like the order's f
      builderApproved: approved >= fee,
      builderFee: { tenthsBps: fee, percent: feePercent(fee) },
    };
  }
}
