import { expect, test } from "bun:test";
import { buildRecord } from "../scripts/deploy-record.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const create = (contractName: string, n: number) => ({ transactionType: "CREATE", contractName, contractAddress: a(n), hash: `0x${n.toString(16).padStart(64, "0")}` });
const tier2 = {
  transactions: [create("TestnetUSDC", 1), create("ClubOracle", 2), create("PerpEngine", 3), create("ERC1967Proxy", 4), create("LiquidityPool", 5), create("TimelockController", 6), ...Array.from({ length: 3 }, () => ({ transactionType: "CALL", function: "listMarket(bytes32,bytes32)" }))],
  receipts: [{ blockNumber: "0x64" }, { blockNumber: "0x6e" }],
  timestamp: 1_800_000_000,
};
const token = { transactions: ["CLBRToken", "CLBRStaking", "BuybackBurn", "FeeRouter", "PromotionVotes", "FanLeagues"].map((n, i) => create(n, 10 + i)), receipts: [{ blockNumber: "0x78" }], timestamp: 1_800_000_100_000 };

test("deployment record from the broadcast records: addresses, blocks, markets, commit", () => {
  const r = buildRecord(46630, tier2 as never, token as never, "abcdef1234567890abcdef1234567890abcdef12", { clubs: ["fb:a", "fb:b"] }, 0);
  expect(r.contracts.perpEngine).toBe(a(4));
  expect(r.contracts.perpEngineImplementation).toBe(a(3));
  expect(r.contracts.fanLeagues).toBe(a(15));
  expect(r.blocks).toEqual({ tier2: [100, 110], clbrSuite: [120, 120], indexFrom: 100 });
  expect(r.marketsListed).toBe(3); // counted from the listing calls
  expect(r.markets.testOnly).toHaveLength(50); // test:e2e-1 .. test:e2e-50 (N-109)
  expect(r.markets.testOnly[0]).toBe("test:e2e-1");
  expect(r.minUnlockedGapSeconds).toBe(3600);
  const old = buildRecord(46630, tier2 as never, token as never, "abcdef1234567890abcdef1234567890abcdef12", { clubs: ["fb:a", "fb:b"] }, 0, 30, 60, ["test:e2e"]);
  expect([old.minUnlockedGapSeconds, old.markets.testOnly]).toEqual([60, ["test:e2e"]]);
  expect(r.commit).toBe("abcdef1");
  expect(r.minPostIntervalSeconds).toBe(600);
  expect(buildRecord(46630, tier2 as never, token as never, "abcdef1234567890abcdef1234567890abcdef12", { clubs: [] }, 0, 30).minPostIntervalSeconds).toBe(30);
  expect(r.deployedAt).toBe("2027-01-15T08:01:40Z"); // milliseconds handled
  expect(() => buildRecord(46630, { ...tier2, transactions: [] } as never, token as never, "x", { clubs: [] }, 0)).toThrow("in the broadcast record");
});
