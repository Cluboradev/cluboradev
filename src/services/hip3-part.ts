import { existsSync, readFileSync } from "node:fs";
import type { LocalAccount } from "viem";
import { HyperliquidClient, Hip3Deployer } from "../hl/client.ts";
import { HcPusher, type HcAsset } from "../oracle/hypercore.ts";
import { hip3Coins, szDecimalsFor, type Hip3Deployment } from "../hip3/config.ts";
import { flagshipMarkets, marketCatalog } from "../markets/catalog.ts";
import { DEPLOY } from "../spec/params.ts";
import type { Alerter } from "../alerts/alerter.ts";
import type { KV } from "../infra/kv.ts";
import { indexHyperCoreTrades } from "./hc.ts";
import { checkHip3Builder, checkHip3Push } from "../alerts/checks.ts";

/** the deployment record written by scripts/hip3-deploy.ts, if the flagships are deployed */
export function readHip3Deployment(network: "testnet" | "mainnet", dir = new URL("../../contracts/deployments/", import.meta.url)): Hip3Deployment | undefined {
  const f = new URL(`hl-${network}.json`, dir);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Hip3Deployment) : undefined;
}

/**
 * The assets the pusher serves: the deployed ones from the record; before a deployment, the
 * planned board on HL_DEX, the one dex we are a sub-deployer of (dry run only: nothing to push to).
 */
export function hip3Assets(rec: Hip3Deployment | undefined, dex: string, formPrice: (c: string) => number | undefined): { assets: HcAsset[]; deployed: boolean } {
  if (rec?.assets.length) return { assets: rec.assets.map((a) => ({ clubId: a.clubId, dex: a.dex, coin: a.coin, szDecimals: a.szDecimals })), deployed: true };
  if (!dex) return { assets: [], deployed: false };
  const board = flagshipMarkets(marketCatalog(), () => 0, formPrice).slice(0, DEPLOY.tier1MaxMarkets);
  const coins = hip3Coins(board);
  return { assets: board.map((m) => ({ clubId: m.clubId, dex, coin: coins.get(m.clubId)!, szDecimals: szDecimalsFor(formPrice(m.clubId) ?? 100) })), deployed: false };
}

/**
 * The worker's "hc pusher" part (B§1, B§6): every HL_PUSH_INTERVAL_MS (3 s; Hyperliquid needs at
 * least 2.5 s between setOracle calls) one setOracle for the Tier-1 dex from the same applied results as
 * the Elysium pusher. Sends only with the oracle updater key, a deployment record and DRY_RUN=0.
 */
export function hip3PusherPart(d: {
  apiUrl: string;
  network: "testnet" | "mainnet";
  dex: string;
  updater?: LocalAccount;
  dry: boolean;
  truth: () => Promise<Map<string, number>>;
  halted: () => Promise<Set<string>>;
  record: (rows: { ts: Date; venue: string; clubId: string; px: number; status: string }[]) => Promise<void>;
  alerts: Alerter;
  kv: KV;
  formPrice: Map<string, number>;
}) {
  const rec = readHip3Deployment(d.network);
  const { assets, deployed } = hip3Assets(rec, d.dex, (c) => d.formPrice.get(c));
  const client = new HyperliquidClient(d.apiUrl, d.updater);
  const sending = deployed && !!d.updater && !d.dry && rec!.oracleUpdater === d.updater.address.toLowerCase();
  const deployers = new Map<string, Hip3Deployer>();
  const pusher = new HcPusher({
    assets,
    deployerFor: (dex) => deployers.get(dex) ?? (deployers.set(dex, new Hip3Deployer(client, dex)), deployers.get(dex)!),
    truth: d.truth,
    halted: d.halted,
    // continue from the oracle the dexes hold, so a restart does not jump the price
    initial: deployed
      ? async () => {
          const m = new Map<string, number>();
          for (const dex of new Set(assets.map((a) => a.dex))) {
            const [meta, ctxs] = await client.metaAndAssetCtxs(dex);
            meta.universe.forEach((u, i) => {
              const a = assets.find((x) => `${x.dex}:${x.coin}` === u.name);
              if (a && ctxs[i]) m.set(a.clubId, Number(ctxs[i]!.oraclePx));
            });
          }
          return m;
        }
      : undefined,
    record: d.record,
    dryRun: !sending,
  });
  const why = !deployed ? "no deployment record (contracts/deployments/hl-" + d.network + ".json)" : !d.updater ? "no oracle updater key (HL_ORACLE_UPDATER_KEYSTORE)" : d.dry ? "DRY_RUN=1" : !sending ? "the key is not the record's oracle updater" : "";
  return {
    assets,
    sending,
    why,
    async step() {
      const res = await pusher.step();
      if (sending) await checkHip3Push(d.alerts, res);
      return res;
    },
    /** the HyperCore indexer: public trades of the deployed flagships → volume and supporters */
    async index() {
      if (!deployed) return 0;
      let n = 0;
      for (const dex of new Set(assets.map((a) => a.dex))) n += await indexHyperCoreTrades(d.kv, client, dex, new Map(assets.filter((a) => a.dex === dex).map((a) => [a.clubId, a.coin])));
      return n;
    },
    /** every 10 minutes: the builder code needs 100 USDC perps account value */
    async builderWatch() {
      if (!rec) return;
      const st = await client.clearinghouseState(rec.builder, "");
      await checkHip3Builder(d.alerts, Number(st.marginSummary.accountValue), rec.builder);
    },
  };
}
