#!/usr/bin/env bun
/**
 * LAUNCH-DAY Box 6b (SPEC_NOTES N-134): after a launch run stopped on a failed transaction, reads the
 * stopped run's record (contracts/broadcast/DeployLaunch.s.sol/<chain>/run-latest.json) and prints the
 * RESUME_* lines that DeployLaunch.finishLaunch() needs, plus what the run got to. Reads files only;
 * sends nothing. Public addresses only.
 *
 *   bun scripts/launch-resume.ts            (chain 99901)
 *   bun scripts/launch-resume.ts 99801
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getAddress } from "viem";

type Run = { transactions: { transactionType: string; contractName?: string; contractAddress?: string; hash?: string }[]; receipts: { transactionHash: string; status: string }[] };

/** the RESUME_* lines for a run that finished steps 1 to 3, or why it cannot be finished */
export function resumeLines(run: Run): { ok: boolean; lines: string[]; reason?: string } {
  const mined = new Set(run.receipts.filter((r) => r.status === "0x1").map((r) => r.transactionHash.toLowerCase()));
  const made = (name: string, nth = 0) => {
    const t = run.transactions.filter((x) => x.transactionType === "CREATE" && x.contractName === name)[nth];
    return t?.contractAddress && t.hash && mined.has(t.hash.toLowerCase()) ? getAddress(t.contractAddress) : undefined;
  };
  const want: [string, string, number][] = [
    ["RESUME_TIMELOCK", "TimelockController", 0],
    ["RESUME_CLBR", "CLBRToken", 0],
    ["RESUME_COMMUNITY_VESTING", "VestingWallet", 0],
    ["RESUME_TEAM_VESTING", "VestingWallet", 1],
    ["RESUME_STAKING", "CLBRStaking", 0],
    ["RESUME_BUYBACK", "BuybackBurn", 0],
    ["RESUME_FEE_ROUTER", "FeeRouter", 0],
    ["RESUME_VOTES", "PromotionVotes", 0],
    ["RESUME_LEAGUES", "FanLeagues", 0],
  ];
  const lines: string[] = [];
  for (const [k, name, nth] of want) {
    const a = made(name, nth);
    if (!a) return { ok: false, lines, reason: `${name}${nth ? ` #${nth + 1}` : ""} is not on chain: the run stopped before step 3 ended. Run Box 6 again with --resume, or ask the dev` };
    lines.push(`${k}=${a}`);
  }
  if (made("ClubOracle") || made("PositionLock")) return { ok: false, lines, reason: "the run got past the pool step (ClubOracle or PositionLock exists): finishLaunch is not for this case; ask the dev" };
  return { ok: true, lines };
}

if (import.meta.main) {
  const chain = Number(process.argv[2] ?? 99901);
  const f = join(import.meta.dir, "..", "contracts", "broadcast", "DeployLaunch.s.sol", String(chain), "run-latest.json");
  if (!existsSync(f)) {
    console.error(`STOP: no launch record at ${f}`);
    process.exit(1);
  }
  const r = resumeLines(JSON.parse(readFileSync(f, "utf8")));
  if (!r.ok) {
    console.error(`STOP: ${r.reason}`);
    process.exit(1);
  }
  console.log("# paste these into contracts/.env, then run Box 6b (finishLaunch)");
  console.log(r.lines.join("\n"));
}
