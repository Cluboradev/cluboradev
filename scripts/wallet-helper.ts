/**
 * Local signing helper for the web app on the test chain (SPEC_NOTES N-117). Test chain 46630 only.
 *
 * It unlocks the clubora-tester keystore (password at a hidden prompt) and listens on 127.0.0.1
 * only. The web app (apps/web) asks it for the address and sends it transactions to sign and
 * broadcast. It refuses:
 *   - any chain but 46630, and Elysium mainnet 99901 by name, at start and on every request;
 *   - a transaction to any address that is not a Clubora contract of the 46630 deployment record;
 *   - a request from any origin but the local web app's, or without the helper's header (so a page
 *     on another site cannot make the browser send one: the header forces a CORS preflight);
 *   - value transfers (the app never sends ETH).
 * It never prints or returns the key. Mainnet uses an ordinary browser wallet instead.
 *
 * Tier 1 (docs/HIP3.md): POST /hl signs Hyperliquid TESTNET actions for the flagships and sends them
 * to the testnet exchange. It rebuilds what it signs from the action itself (never the page's typed
 * data) and refuses anything but: updateLeverage (isolated, ≤ 3x), order (with our builder code at
 * ≤ 0.05%), sendAsset of USDC to the tester itself, approveBuilderFee of exactly 0.05% for our builder.
 *
 *   bun scripts/wallet-helper.ts --chain 46630
 */
import { createPublicClient, createWalletClient, http, isAddress, type Address, type Hex, type LocalAccount } from "viem";
import { existsSync, readFileSync } from "node:fs";
import { accountFor } from "../src/keys/keystore.ts";
import { TEST_ONLY_NETWORKS } from "../src/config/test-networks.ts";
import { CHAINS } from "../src/spec/params.ts";
import { revertName } from "../src/chain/revert.ts";
import { clubOracleAbi, erc20Abi, liquidityPoolAbi, perpEngineAbi } from "../src/chain/abi.ts";
import { approveBuilderFeeTypedData, l1TypedData, sendAssetTypedData, splitSig } from "../src/hl/signing.ts";
import { HIP3 } from "../src/spec/params.ts";
import { TIER1_BUILDER_FEE } from "../src/config/index.ts";

export const HL_TESTNET_EXCHANGE = "https://api.hyperliquid-testnet.xyz/exchange";

/**
 * One Hyperliquid step from the page → the typed data the helper signs, rebuilt from the action,
 * or why it is refused. Testnet only. Pure (tested).
 */
export function hlTypedData(step: { action?: Record<string, any>; nonce?: number }, me: string, builder: string | undefined): { typedData: object } | { error: string } {
  const a = step.action;
  const n = step.nonce;
  if (!a || typeof a !== "object" || !Number.isSafeInteger(n) || n! <= 0) return { error: "bad step" };
  if (!builder) return { error: "flagships not deployed (contracts/deployments/hl-testnet.json)" };
  const b = builder.toLowerCase();
  switch (a.type) {
    case "updateLeverage":
      if (a.isCross !== false) return { error: "refused: Tier 1 is isolated margin only" };
      if (!Number.isInteger(a.leverage) || a.leverage < 1 || a.leverage > HIP3.maxLeverage) return { error: `refused: leverage above ${HIP3.maxLeverage}x` };
      return { typedData: l1TypedData(a, n!, false) };
    case "order":
      if (a.builder?.b !== b) return { error: "refused: order without our builder code" };
      if (!Number.isInteger(a.builder.f) || a.builder.f < 0 || a.builder.f > TIER1_BUILDER_FEE.tenthsBps) return { error: "refused: builder fee above 0.05%" };
      if (!Array.isArray(a.orders) || !a.orders.length || a.orders.some((o: any) => !Number.isInteger(o.a) || o.a < 100_000)) return { error: "refused: not a HIP-3 flagship order" };
      return { typedData: l1TypedData(a, n!, false) };
    case "sendAsset": {
      if (a.hyperliquidChain !== "Testnet" || a.signatureChainId !== "0x66eee") return { error: "refused: Hyperliquid testnet only" };
      if (String(a.destination).toLowerCase() !== me.toLowerCase()) return { error: "refused: margin moves only between the tester's own balances" };
      if (a.token !== "USDC" || a.fromSubAccount !== "" || a.nonce !== n || !/^\d+(\.\d+)?$/.test(String(a.amount))) return { error: "refused: bad transfer" };
      const td = sendAssetTypedData({ destination: me as Address, sourceDex: String(a.sourceDex), destinationDex: String(a.destinationDex), token: "USDC", amount: String(a.amount), nonce: n! }, false);
      if (JSON.stringify(td.action) !== JSON.stringify({ ...td.action, ...a })) return { error: "refused: unexpected transfer fields" };
      return { typedData: { domain: td.domain, types: td.types, primaryType: td.primaryType, message: td.message } };
    }
    case "approveBuilderFee": {
      if (a.hyperliquidChain !== "Testnet" || a.signatureChainId !== "0x66eee" || a.nonce !== n) return { error: "refused: Hyperliquid testnet only" };
      if (String(a.builder).toLowerCase() !== b || a.maxFeeRate !== TIER1_BUILDER_FEE.percent) return { error: "refused: only 0.05% for our builder" };
      const td = approveBuilderFeeTypedData(a.builder, a.maxFeeRate, n!, false);
      return { typedData: { domain: td.domain, types: td.types, primaryType: td.primaryType, message: td.message } };
    }
    default:
      return { error: `refused: ${String(a.type)} is not a Tier 1 action` };
  }
}

/** known contract errors, so a refused transaction is reported by name (e.g. "Locked()") */
const ERRORS = [...perpEngineAbi, ...liquidityPoolAbi, ...erc20Abi, ...clubOracleAbi].filter((x) => x.type === "error");

export const HELPER = {
  chainId: 46630,
  host: "127.0.0.1",
  port: 8790,
  header: "x-clubora-wallet",
  origins: ["http://127.0.0.1:4186", "http://localhost:4186"],
  keystore: "clubora-tester",
} as const;

export interface SendBody {
  chainId: number;
  to: string;
  data: string;
  value?: string;
  gas?: string;
}

/** The checks every request must pass; returns why it is refused, or null. Pure (tested). */
export function refuse(req: { method: string; origin: string | null; header: string | null }, body: SendBody | null, allowedTo: Set<string>, origins: readonly string[] = HELPER.origins): string | null {
  if (!req.origin || !origins.includes(req.origin)) return "origin not allowed";
  if (req.method === "POST" && req.header !== "1") return "missing helper header";
  if (!body) return null;
  if (body.chainId === CHAINS.elysiumMainnet) return "refused: Elysium mainnet (99901) is never signed by this helper";
  if (body.chainId !== HELPER.chainId) return `refused: chain ${body.chainId} (this helper signs on ${HELPER.chainId} only)`;
  if (typeof body.to !== "string" || !isAddress(body.to)) return "bad to address";
  if (!allowedTo.has(body.to.toLowerCase())) return "refused: not a Clubora contract of the 46630 deployment";
  if (typeof body.data !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(body.data) || body.data.length < 10) return "bad calldata";
  if (body.value && BigInt(body.value) !== 0n) return "refused: the helper sends no ETH";
  if (body.gas !== undefined && !/^\d+$/.test(String(body.gas))) return "bad gas";
  return null;
}

/** the Clubora contracts of the 46630 deployment record (contracts/deployments/46630.json) */
export function allowedContracts(recordJson: string): Set<string> {
  const rec = JSON.parse(recordJson) as { chainId: number; contracts: Record<string, string> };
  if (rec.chainId !== HELPER.chainId) throw new Error(`deployment record is for chain ${rec.chainId}`);
  const keys = ["usdc", "perpEngine", "liquidityPool", "clbrToken", "clbrStaking", "promotionVotes", "fanLeagues"];
  return new Set(keys.map((k) => rec.contracts[k]?.toLowerCase()).filter((a): a is string => !!a));
}

async function main() {
  const args = process.argv.slice(2);
  const chain = Number(args[args.indexOf("--chain") + 1]);
  if (chain === CHAINS.elysiumMainnet) throw new Error("refused: this helper never runs on Elysium mainnet (99901); mainnet uses a browser wallet");
  if (chain !== HELPER.chainId) throw new Error(`usage: bun scripts/wallet-helper.ts --chain ${HELPER.chainId} (test chain only)`);
  const rpcUrl = TEST_ONLY_NETWORKS[HELPER.chainId].rpcUrl;
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const got = await pub.getChainId();
  if (got !== HELPER.chainId) throw new Error(`RPC serves chain ${got}, not ${HELPER.chainId}`);
  const allowedTo = allowedContracts(readFileSync(new URL("../contracts/deployments/46630.json", import.meta.url), "utf8"));
  const account = (await accountFor("TESTER", { TESTER_KEYSTORE: HELPER.keystore })) as LocalAccount;
  const chainDef = { id: HELPER.chainId, name: "test chain 46630", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  const wallet = createWalletClient({ account, chain: chainDef, transport: http(rpcUrl) });

  const cors = (origin: string | null) => ({
    "access-control-allow-origin": origin && (HELPER.origins as readonly string[]).includes(origin) ? origin : "null",
    "access-control-allow-methods": "GET, POST",
    "access-control-allow-headers": `content-type, ${HELPER.header}`,
    vary: "origin",
  });
  const json = (origin: string | null, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors(origin) } });
  // the builder address of the flagship deployment, read on each request (the record appears after deploy)
  const hlBuilder = () => {
    const f = new URL("../contracts/deployments/hl-testnet.json", import.meta.url);
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { builder: string }).builder : undefined;
  };
  let queue: Promise<unknown> = Promise.resolve(); // one transaction at a time: nonces stay in order

  Bun.serve({
    hostname: HELPER.host,
    port: HELPER.port,
    async fetch(req) {
      const origin = req.headers.get("origin");
      const url = new URL(req.url);
      if (req.method === "OPTIONS") return new Response(null, { status: (HELPER.origins as readonly string[]).includes(origin ?? "") ? 204 : 403, headers: cors(origin) });
      const base = { method: req.method, origin, header: req.headers.get(HELPER.header) };
      if (req.method === "GET" && url.pathname === "/wallet") {
        const why = refuse(base, null, allowedTo);
        if (why) return json(origin, { error: why }, 403);
        return json(origin, { address: account.address, chainId: HELPER.chainId });
      }
      if (req.method === "POST" && url.pathname === "/send") {
        let body: SendBody;
        try {
          body = (await req.json()) as SendBody;
        } catch {
          return json(origin, { error: "body is not JSON" }, 400);
        }
        const why = refuse(base, body, allowedTo);
        if (why) {
          console.log(`refused: ${why}`);
          return json(origin, { error: why }, 403);
        }
        const run = async () => {
          const to = body.to as Address;
          const data = body.data as Hex;
          const gas = body.gas ? BigInt(body.gas) : ((await pub.estimateGas({ account: account.address, to, data })) * 3n) / 2n;
          const hash = await wallet.sendTransaction({ to, data, gas, value: 0n });
          const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
          console.log(`${new Date().toISOString().slice(11, 19)} sent ${data.slice(0, 10)} to ${to} gas ${gas}: ${r.status} ${hash}`);
          return { hash, status: r.status, blockNumber: String(r.blockNumber), gasUsed: String(r.gasUsed) };
        };
        const p = queue.then(run, run);
        queue = p.catch(() => undefined);
        try {
          return json(origin, await p);
        } catch (e) {
          const name = revertName(e, ERRORS);
          const msg = name ? `would revert: ${name}` : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message.split("\n")[0]);
          console.log(`failed: ${msg}`);
          return json(origin, { error: msg }, 400);
        }
      }
      if (req.method === "POST" && url.pathname === "/hl") {
        const why = refuse(base, null, allowedTo);
        if (why) return json(origin, { error: why }, 403);
        let body: { steps?: { action?: Record<string, any>; nonce?: number }[] };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return json(origin, { error: "body is not JSON" }, 400);
        }
        const steps = Array.isArray(body.steps) ? body.steps.slice(0, 4) : [];
        const builder = hlBuilder();
        const checked = steps.map((st) => hlTypedData(st, account.address, builder));
        const bad = checked.find((c) => "error" in c) as { error: string } | undefined;
        if (!steps.length || bad) return json(origin, { error: bad?.error ?? "no steps" }, 403);
        const out: unknown[] = [];
        for (const [i, st] of steps.entries()) {
          const sig = await account.signTypedData((checked[i] as { typedData: object }).typedData as never);
          const r = await fetch(HL_TESTNET_EXCHANGE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: st.action, nonce: st.nonce, signature: splitSig(sig), vaultAddress: null }) });
          const res = (await r.json().catch(() => ({ status: "err", response: `HTTP ${r.status}` }))) as { status?: string; response?: any };
          const inner = res.response?.data?.statuses?.[0];
          const err = res.status !== "ok" ? String(res.response) : inner?.error;
          console.log(`${new Date().toISOString().slice(11, 19)} hyperliquid ${st.action!.type}: ${err ? `refused: ${err}` : "ok"}`);
          out.push(res);
          if (err) return json(origin, { error: `Hyperliquid: ${err}`, results: out }, 400);
        }
        return json(origin, { results: out });
      }
      return json(origin, { error: "not found" }, 404);
    },
  });
  console.log(`wallet helper on http://${HELPER.host}:${HELPER.port} for ${account.address}, chain ${HELPER.chainId} only. Keep this window open.`);
}

if (import.meta.main) await main();
