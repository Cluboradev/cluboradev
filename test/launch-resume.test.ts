import { expect, test } from "bun:test";
import { resumeLines } from "../scripts/launch-resume.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const names = ["TimelockController", "CLBRToken", "VestingWallet", "VestingWallet", "CLBRStaking", "BuybackBurn", "FeeRouter", "PromotionVotes", "FanLeagues"];
const run = (extra: string[] = [], failLast = false) => {
  const all = [...names, ...extra];
  return {
    transactions: all.map((n, i) => ({ transactionType: "CREATE", contractName: n, contractAddress: a(i + 1), hash: h(i + 1) })),
    receipts: all.map((_, i) => ({ transactionHash: h(i + 1), status: failLast && i === all.length - 1 ? "0x0" : "0x1" })),
  };
};

test("a run stopped after step 3 gives the nine RESUME lines, vesting in order", () => {
  const r = resumeLines(run());
  expect(r.ok).toBe(true);
  expect(r.lines).toHaveLength(9);
  expect(r.lines[2]).toBe(`RESUME_COMMUNITY_VESTING=${a(3)}`);
  expect(r.lines[3]).toBe(`RESUME_TEAM_VESTING=${a(4)}`);
});

test("a run stopped before step 3 ended is refused", () => {
  const r = resumeLines(run([], true));
  expect(r.ok).toBe(false);
  expect(r.reason).toContain("FanLeagues");
});

test("a run past the pool step is refused", () => {
  expect(resumeLines(run(["PositionLock"])).ok).toBe(false);
  expect(resumeLines(run(["ClubOracle"])).ok).toBe(false);
});
