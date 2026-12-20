/**
 * Test chains only: the e2e markets the Tier 2 deploy lists ("test:e2e-1" .. "test:e2e-50", sport
 * "test"), which no service prices or locks. The e2e takes a fresh one each run, so it never
 * depends on a previous run's price, lock or ClubOracle's gap between locks (N-104, N-109).
 * Deployments before N-109 list the single market "test:e2e".
 */
export const TEST_MARKET_COUNT = 50;
export const TEST_MARKETS: readonly string[] = Array.from({ length: TEST_MARKET_COUNT }, (_, i) => `test:e2e-${i + 1}`);
export const LEGACY_TEST_MARKET = "test:e2e";
export const isTestMarket = (clubId: string) => clubId === LEGACY_TEST_MARKET || clubId.startsWith("test:e2e-");
