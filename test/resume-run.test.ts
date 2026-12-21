import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { created, readRun } from "../scripts/deployed-env.ts";

// Review L-32: after a launch resumed with `--sig finishLaunch()` (LAUNCH-DAY Box 6b), Forge writes the resume
// to finishLaunch-latest.json and leaves the stopped run in run-latest.json. The record, Sourcify and env
// scripts read both, so they see the oracle, engine, pool and PositionLock the resume made.

const tx = (contractName: string, contractAddress: string) => ({ transactionType: "CREATE", contractName, contractAddress });
const stopped = { timestamp: 1_000, transactions: [tx("TimelockController", "0x01"), tx("CLBRToken", "0x02")], receipts: [{ blockNumber: "0x10" }, { blockNumber: "0x11" }] };
const resume = { timestamp: 2_000, transactions: [tx("ClubOracle", "0x03"), tx("ERC1967Proxy", "0x04"), tx("LiquidityPool", "0x05"), tx("PositionLock", "0x06")], receipts: [{ blockNumber: "0x20" }] };

function dir(files: Record<string, unknown>) {
  const b = mkdtempSync(join(tmpdir(), "clubora-broadcast-"));
  const d = join(b, "DeployLaunch.s.sol", "99901");
  mkdirSync(d, { recursive: true });
  for (const [f, v] of Object.entries(files)) writeFileSync(join(d, f), JSON.stringify(v));
  return b;
}

describe("a resumed launch is read as one run (L-32)", () => {
  test("run-latest alone: the run as it is", () => {
    const r = readRun("", "DeployLaunch.s.sol", 99901, dir({ "run-latest.json": stopped }))!;
    expect(created(r, "ClubOracle")).toBeUndefined();
    expect(created(r, "TimelockController")).toBe("0x01");
  });

  test("stopped run + later finishLaunch: both, with the resume's contracts", () => {
    const r = readRun("", "DeployLaunch.s.sol", 99901, dir({ "run-latest.json": stopped, "finishLaunch-latest.json": resume }))!;
    for (const [n, a] of [["TimelockController", "0x01"], ["CLBRToken", "0x02"], ["ClubOracle", "0x03"], ["ERC1967Proxy", "0x04"], ["LiquidityPool", "0x05"], ["PositionLock", "0x06"]]) expect(created(r, n!)).toBe(a);
    expect(r.receipts.length).toBe(3);
    expect(Math.min(...r.receipts.map((x) => Number(BigInt(x.blockNumber))))).toBe(0x10); // FROM_BLOCK: the first run's start
  });

  test("a name made in both runs reads as the resume's", () => {
    const again = { ...resume, transactions: [tx("TimelockController", "0x99"), ...resume.transactions] };
    const r = readRun("", "DeployLaunch.s.sol", 99901, dir({ "run-latest.json": stopped, "finishLaunch-latest.json": again }))!;
    expect(created(r, "TimelockController")).toBe("0x99");
  });

  test("an older finishLaunch (before a fresh launch run) is left out", () => {
    const r = readRun("", "DeployLaunch.s.sol", 99901, dir({ "run-latest.json": { ...stopped, timestamp: 3_000 }, "finishLaunch-latest.json": resume }))!;
    expect(created(r, "ClubOracle")).toBeUndefined();
  });

  test("the record, Sourcify and env scripts all read through readRun", async () => {
    for (const f of ["deploy-record.ts", "verify-sourcify.ts"]) {
      const src = await Bun.file(join(import.meta.dir, "..", "scripts", f)).text();
      expect(src).toContain("readRun(");
      expect(src).not.toContain("run-latest.json");
    }
  });
});
