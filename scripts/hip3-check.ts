/**
 * Read-only checks against Hyperliquid (docs/HIP3.md). Signs and sends nothing.
 *
 *   bun --env-file=.env scripts/hip3-check.ts [--dex <name>] [--route sub|launch] [--tester 0x...]
 *
 * Prints: the dex (owner, oracle updater, assets listed) and whether it has added our address as a
 * sub-deployer for every action we need, the listings free and at auction, the deploy auction, the deployer/builder's
 * perps and spot balances (the builder code needs 100 USDC perps account value), the tester's
 * balances and builder approval, and the deployed flagships' oracle and mark prices.
 * Exit code 0 when everything needed to deploy and trade is in place, 2 when something is missing.
 */
import { HyperliquidClient } from "../src/hl/client.ts";
import { readHip3Deployment } from "../src/services/hip3-part.ts";
import { LIMITS } from "../src/alerts/checks.ts";
import { TIER1_BUILDER_FEE } from "../src/config/index.ts";
import { needRoute, listingCost, missingGrants, type PerpDexInfo } from "../src/hip3/config.ts";
import { DEPLOY } from "../src/spec/params.ts";

export const HL_TESTNET_INFO = "https://api.hyperliquid-testnet.xyz";

const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
const api = process.env.HL_API_URL ?? HL_TESTNET_INFO;
if (!api.includes("testnet")) throw new Error("this check reads Hyperliquid testnet only");
const dexName = arg("--dex") ?? process.env.HL_DEX ?? "";
const route = needRoute(arg("--route") ?? process.env.HIP3_ROUTE);
const deployer = (process.env.HL_DEPLOYER_ADDRESS ?? process.env.HL_ORACLE_UPDATER ?? "").toLowerCase();
const tester = (arg("--tester") ?? process.env.TESTER_ADDRESS ?? "").toLowerCase();
const c = new HyperliquidClient(api);
const missing: string[] = [];

const all = ((await c.perpDexs()) as (PerpDexInfo | null)[]).filter(Boolean) as PerpDexInfo[];
console.log(`Hyperliquid testnet: ${all.length} perp dexes; route ${route === "sub" ? "(a) sub-deployer on an existing exchange" : "(b) Kinetiq Launch"}`);
const dex = dexName ? all.find((y) => y.name === dexName) : undefined;
if (!dexName) missing.push("HL_DEX not set: the dex we are added to as a sub-deployer");
else if (!dex) missing.push(`dex ${dexName} does not exist${route === "launch" ? " (Kinetiq Launch creates it)" : ""}`);
else {
  const listed = (await c.meta(dexName)).universe.length;
  console.log(`  dex ${dexName} (${dex.fullName ?? ""}): owner ${dex.deployer}, oracle updater ${dex.oracleUpdater}, ${listed} asset(s) listed`);
  const cost = listingCost(listed, DEPLOY.tier1MaxMarkets, DEPLOY.launch.freeListings);
  console.log(`  listings for the ${DEPLOY.tier1MaxMarkets} flagships: ${cost.free} free, ${cost.auction} at the deploy auction`);
  const lack = deployer ? missingGrants(dex, deployer) : [];
  if (lack.length) missing.push(`the dex owner has not added ${deployer} as a sub-deployer for: ${lack.join(", ")}`);
  else if (deployer) console.log(`  sub-deployer grants for ${deployer}: all in place`);
}
const auction = (await c.auctionStatus()) as { currentGas: string | null; startTimeSeconds: number; durationSeconds: number };
console.log(`deploy auction: ${auction.currentGas ?? "-"} HYPE now (a listing past the dex's first 3)`);

const bal = async (who: string, label: string) => {
  const [perp, spot] = await Promise.all([c.clearinghouseState(who, ""), c.info<{ balances: { coin: string; total: string }[] }>({ type: "spotClearinghouseState", user: who })]);
  const usdcSpot = Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0);
  const hype = Number(spot.balances.find((b) => b.coin === "HYPE")?.total ?? 0);
  console.log(`${label} ${who}: perps account value ${Number(perp.marginSummary.accountValue).toFixed(2)} USDC, spot ${usdcSpot.toFixed(2)} USDC, ${hype} HYPE`);
  return { perp: Number(perp.marginSummary.accountValue), usdcSpot, hype };
};
if (deployer) {
  const b = await bal(deployer, "deployer / oracle updater / builder");
  if (b.perp < LIMITS.hip3BuilderMinUsdc) missing.push(`builder ${deployer}: ${b.perp.toFixed(2)} USDC perps, needs ${LIMITS.hip3BuilderMinUsdc}`);
} else missing.push("HL_DEPLOYER_ADDRESS not set");
if (tester) {
  const b = await bal(tester, "tester");
  if (b.perp + b.usdcSpot < 20) missing.push(`tester ${tester}: ${(b.perp + b.usdcSpot).toFixed(2)} USDC, needs about 20 for two small trades`);
  if (deployer) console.log(`tester builder approval for ${deployer}: ${await c.maxBuilderFee(tester, deployer)} tenths of a bp (needs ${TIER1_BUILDER_FEE.tenthsBps}; the app asks for it)`);
}

const rec = readHip3Deployment("testnet");
if (rec) {
  console.log(`deployment record: ${rec.assets.length} flagships on ${rec.dexes.join(", ")}`);
  for (const dex of rec.dexes) {
    const [meta, ctxs] = await c.metaAndAssetCtxs(dex).catch(() => [{ universe: [] }, []] as never);
    meta.universe.forEach((u: { name: string; maxLeverage: number }, i: number) => console.log(`  ${u.name.padEnd(12)} oracle ${ctxs[i]?.oraclePx} mark ${ctxs[i]?.markPx} max ${u.maxLeverage}x OI ${ctxs[i]?.openInterest}`));
  }
} else console.log("deployment record: none yet (scripts/hip3-deploy.ts --send writes it)");

console.log(missing.length ? `\nMISSING:\n- ${missing.join("\n- ")}` : "\nREADY");
process.exit(missing.length ? 2 : 0);
