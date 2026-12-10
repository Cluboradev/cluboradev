import { NOT_AFFILIATED } from "../content/legal.ts";
import { methodology } from "../content/methodology.ts";
import { SPORTS, HIP3, TIER2 } from "../spec/params.ts";
import { marketCatalog } from "../markets/catalog.ts";

/** Every fixed text the API can return; scanned by test/wording.test.ts (O "What we don't say"). */
export async function allApiTexts(): Promise<string[]> {
  const ms = marketCatalog();
  return [
    NOT_AFFILIATED,
    ...SPORTS.map((s) => JSON.stringify(methodology(s))),
    ...ms.flatMap((m) => [m.name, m.ticker, `Back ${m.name}`]),
    // order and error messages
    `Tier 2 leverage is at most ${TIER2.maxLeverage}x`,
    `Tier 1 leverage is at most ${HIP3.maxLeverage}x`,
    "leverage must be positive",
    "Elysium contracts not configured",
    "builder address not configured (HL_BUILDER_ADDRESS)",
    "club is not listed on HIP-3",
    "limitPx required for Tier 1",
    "approve USDC collateral",
    "open position",
    "isolated margin, leverage ≤ 3x",
    "order with builder code",
    "frontend",
  ];
}
