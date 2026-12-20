import type { LocalAccount, Address } from "viem";
import { l1TypedData } from "./signing.ts";
import type { HyperCoreDeployer } from "../oracle/hypercore.ts";
import type { Hip3Asset } from "../hip3/config.ts";

/**
 * HyperCore client (Tier 1): info reads and signed L1 actions to /exchange. HIP-3 deployer actions
 * are `perpDeploy` variants; their shapes follow the HIP-3 deployer documentation and must be
 * checked on testnet before mainnet (N-069). Nothing is sent unless a signer is given.
 */
export class HyperliquidClient {
  constructor(
    readonly apiUrl: string,
    private signer?: LocalAccount,
    private fetcher: typeof fetch = fetch,
    private nonce: () => number = (() => {
      let last = 0;
      return () => (last = Math.max(Date.now(), last + 1));
    })(),
  ) {}

  get isMainnet() {
    return !this.apiUrl.includes("testnet");
  }

  async info<T = unknown>(body: Record<string, unknown>): Promise<T> {
    const r = await this.fetcher(`${this.apiUrl}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`info ${body.type}: HTTP ${r.status}`);
    return (await r.json()) as T;
  }

  async exchange(action: Record<string, unknown>): Promise<unknown> {
    if (!this.signer) throw new Error("no HyperCore signer configured");
    const nonce = this.nonce();
    const sig = await this.signer.signTypedData(l1TypedData(action, nonce, this.isMainnet) as never);
    const signature = { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) };
    const r = await this.fetcher(`${this.apiUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, nonce, signature, vaultAddress: null }) });
    const body = (await r.json()) as { status?: string; response?: unknown };
    if (!r.ok || body.status !== "ok") throw new Error(`exchange ${String(action.type)}: ${JSON.stringify(body)}`);
    return body.response;
  }

  // ── reads ──
  perpDexs() {
    return this.info<unknown[]>({ type: "perpDexs" });
  }
  meta(dex: string) {
    return this.info<{ universe: { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean }[] }>({ type: "meta", dex });
  }
  auctionStatus() {
    return this.info({ type: "perpDeployAuctionStatus" });
  }
  l2Book(coin: string) {
    return this.info<{ levels: [{ px: string; sz: string }[], { px: string; sz: string }[]] }>({ type: "l2Book", coin });
  }
  metaAndAssetCtxs(dex: string) {
    return this.info<[{ universe: { name: string; szDecimals: number; maxLeverage: number }[] }, { oraclePx: string; markPx: string; openInterest: string; dayNtlVlm: string }[]]>({ type: "metaAndAssetCtxs", dex });
  }
  clearinghouseState(user: string, dex = "") {
    return this.info<{ marginSummary: { accountValue: string }; withdrawable: string; assetPositions: { position: { coin: string; szi: string; entryPx: string; positionValue: string; unrealizedPnl: string; marginUsed: string; liquidationPx: string | null; leverage: { type: string; value: number } } }[] }>({ type: "clearinghouseState", user, dex });
  }
  maxBuilderFee(user: string, builder: string) {
    return this.info<number>({ type: "maxBuilderFee", user, builder });
  }
  spotMeta() {
    return this.info<{ tokens: { name: string; index: number; tokenId: string }[] }>({ type: "spotMeta" });
  }
  userFills(user: string) {
    return this.info<{ coin: string; px: string; sz: string; side: string; time: number; dir: string; closedPnl: string; fee: string; builderFee?: string; hash: string; oid: number }[]>({ type: "userFills", user });
  }
  recentTrades(coin: string) {
    return this.info<{ coin: string; px: string; sz: string; time: number; users?: [string, string]; side: string }[]>({ type: "recentTrades", coin });
  }
}

/** HIP-3 perpDeploy actions (B§6). Prices sorted by coin, as the deployer API expects. */
export const hip3Actions = {
  registerAsset(dex: string, a: Hip3Asset, maxGas: number | null, schema: { fullName: string; collateralToken: number; oracleUpdater: Address } | null) {
    return {
      type: "perpDeploy",
      registerAsset: {
        maxGas,
        assetRequest: { coin: `${dex}:${a.coin}`, szDecimals: a.szDecimals, oraclePx: a.oraclePx, marginTableId: a.maxLeverage, onlyIsolated: a.onlyIsolated },
        dex,
        schema: schema ? { fullName: schema.fullName, collateralToken: schema.collateralToken, oracleUpdater: schema.oracleUpdater.toLowerCase() } : null,
      },
    };
  },
  setOracle(dex: string, oraclePxs: Record<string, string>, markPxs: Record<string, string>) {
    const sorted = (o: Record<string, string>) => Object.entries(o).map(([c, p]) => [`${dex}:${c}`, p] as [string, string]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
    return { type: "perpDeploy", setOracle: { dex, oraclePxs: sorted(oraclePxs), markPxs: [sorted(markPxs)], externalPerpPxs: sorted(oraclePxs) } };
  },
  haltTrading(dex: string, coin: string, isHalted: boolean) {
    return { type: "perpDeploy", haltTrading: { coin: `${dex}:${coin}`, isHalted } };
  },
  setOpenInterestCaps(dex: string, caps: Record<string, number>) {
    return { type: "perpDeploy", setOpenInterestCaps: Object.entries(caps).map(([c, n]) => [`${dex}:${c}`, Math.round(n)]).sort() };
  },
  setFundingMultipliers(dex: string, mults: Record<string, string>) {
    return { type: "perpDeploy", setFundingMultipliers: Object.entries(mults).map(([c, m]) => [`${dex}:${c}`, m]).sort() };
  },
  setSubDeployers(dex: string, user: Address, variants: string[]) {
    return { type: "perpDeploy", setSubDeployers: { dex, subDeployers: variants.map((variant) => ({ variant, user: user.toLowerCase(), allowed: true })) } };
  },
};

/** The deployer used by oracle-pusher-hc and halt-guard. */
export class Hip3Deployer implements HyperCoreDeployer {
  constructor(private client: HyperliquidClient, private dex: string) {}
  async setOracle(oraclePxs: Record<string, string>, markPxs: Record<string, string>) {
    await this.client.exchange(hip3Actions.setOracle(this.dex, oraclePxs, markPxs));
  }
  async haltTrading(asset: string, halted: boolean) {
    await this.client.exchange(hip3Actions.haltTrading(this.dex, asset, halted));
  }
}
