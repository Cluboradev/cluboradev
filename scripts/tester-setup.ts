/**
 * Gives the clubora-tester wallet test ETH, test USDC and CLBR for the web app's browser run on the test chain (SPEC_NOTES N-117)
 * and opens the month's promotion vote once the tester has staked. Test chain 46630 only.
 *
 *   1. clubora-deployer (password at a hidden prompt): sends test ETH for gas to the tester (and a
 *      little to the timelock proposer for its two transactions), mints test USDC to the tester;
 *   2. clubora-timelock-proposer (password at a hidden prompt; it holds the test CLBR supply):
 *      sends test CLBR to the tester;
 *   3. waits until the tester has staked CLBR (vote weight is the stake at the round's opening,
 *      PromotionVotes), then opens the round for the volume-rule candidate (the top Tier-2 market by
 *      30-day volume, from the API) through the timelock (0 s delay on 46630), and exits.
 *
 *   bun scripts/tester-setup.ts --chain 46630
 */
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, parseAbi, parseEther, parseUnits, toHex, type Address, type Hex, type LocalAccount } from "viem";
import { readFileSync } from "node:fs";
import { accountFor } from "../src/keys/keystore.ts";
import { TEST_ONLY_NETWORKS } from "../src/config/test-networks.ts";
import { CHAINS } from "../src/spec/params.ts";

export const SETUP = {
  chainId: 46630,
  testerEth: parseEther("0.01"),
  proposerEth: parseEther("0.002"),
  testerUsdc: parseUnits("50000", 6),
  testerClbr: parseUnits("20000", 18),
  minStake: parseUnits("100", 18),
  roundDays: 7,
  waitStakeMs: 3 * 3600_000,
  api: "http://127.0.0.1:8787",
} as const;

const abi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function staked(address) view returns (uint256)",
  "function open(bytes32 month, bytes32 clubId, uint256 volume30d, uint64 endsAt) returns (uint256 id)",
  "function roundCount() view returns (uint256)",
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable",
  "function getMinDelay() view returns (uint256)",
]);

/** "2026-12" as the bytes32 the PromotionVotes round stores */
export const monthKey = (d: Date) => toHex(d.toISOString().slice(0, 7), { size: 32 });

async function main() {
  const args = process.argv.slice(2);
  const chain = Number(args[args.indexOf("--chain") + 1]);
  if (chain === CHAINS.elysiumMainnet || chain !== SETUP.chainId) throw new Error(`usage: bun scripts/tester-setup.ts --chain ${SETUP.chainId} (test chain only; never mainnet)`);
  const rpcUrl = TEST_ONLY_NETWORKS[SETUP.chainId].rpcUrl;
  const pub = createPublicClient({ transport: http(rpcUrl) });
  if ((await pub.getChainId()) !== SETUP.chainId) throw new Error("RPC is not chain 46630");
  const rec = JSON.parse(readFileSync(new URL("../contracts/deployments/46630.json", import.meta.url), "utf8")) as { chainId: number; contracts: Record<string, Address> };
  if (rec.chainId !== SETUP.chainId) throw new Error("deployment record is not for 46630");
  const need = ["usdc", "clbrToken", "clbrStaking", "promotionVotes", "timelock"] as const;
  for (const k of need) if (!rec.contracts[k]) throw new Error(`deployment record has no ${k}`);
  const c = rec.contracts as Record<(typeof need)[number], Address>;
  const tester = readFileSync(new URL("../.wallets/clubora-tester.addr", import.meta.url), "utf8").trim() as Address;
  const proposerAddr = readFileSync(new URL("../.wallets/clubora-timelock-proposer.addr", import.meta.url), "utf8").trim() as Address;
  const chainDef = { id: SETUP.chainId, name: "test chain 46630", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  const send = async (account: LocalAccount, to: Address, data: Hex | undefined, value = 0n, note = "") => {
    const w = createWalletClient({ account, chain: chainDef, transport: http(rpcUrl) });
    const hash = await w.sendTransaction({ to, data, value });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${note} reverted: ${hash}`);
    console.log(`  ${note}: ${hash}`);
  };
  console.log(`tester ${tester}, chain ${SETUP.chainId}`);

  const deployer = (await accountFor("DEPLOYER", { DEPLOYER_KEYSTORE: "clubora-deployer" }))!;
  await send(deployer, tester, undefined, SETUP.testerEth, "test ETH to the tester");
  await send(deployer, proposerAddr, undefined, SETUP.proposerEth, "test ETH to the timelock proposer (gas)");
  await send(deployer, c.usdc, encodeFunctionData({ abi, functionName: "mint", args: [tester, SETUP.testerUsdc] }), 0n, "50,000 test USDC to the tester");

  const proposer = (await accountFor("PROPOSER", { PROPOSER_KEYSTORE: "clubora-timelock-proposer" }))!;
  await send(proposer, c.clbrToken, encodeFunctionData({ abi, functionName: "transfer", args: [tester, SETUP.testerClbr] }), 0n, "20,000 test CLBR to the tester");
  console.log("sent. Waiting for the tester to stake CLBR in the web app (Fan hub), then the promotion vote opens...");

  const until = Date.now() + SETUP.waitStakeMs;
  while (((await pub.readContract({ address: c.clbrStaking, abi, functionName: "staked", args: [tester] })) as bigint) < SETUP.minStake) {
    if (Date.now() > until) throw new Error("the tester did not stake within 3 hours; run this script again to open the vote");
    await new Promise((r) => setTimeout(r, 15_000));
  }
  await new Promise((r) => setTimeout(r, 2_000)); // the round's snapshot is one second before it opens
  const promo = (await (await fetch(`${SETUP.api}/trpc/app.promotion`)).json()) as { result: { data: { nominees: { clubId: string; volume30d: number }[] } } };
  const top = promo.result.data.nominees.find((n) => n.volume30d > 0);
  if (!top) throw new Error("no Tier-2 market has 30-day volume yet: trade one in the web app, then run this again");
  const now = Math.floor(Date.now() / 1000);
  const data = encodeFunctionData({ abi, functionName: "open", args: [monthKey(new Date()), keccak256(toHex(top.clubId)), parseUnits(top.volume30d.toFixed(6), 6), BigInt(now + SETUP.roundDays * 86400)] });
  const salt = keccak256(toHex(`clubora-promotion-${now}`));
  const zero = `0x${"0".repeat(64)}` as Hex;
  const delay = (await pub.readContract({ address: c.timelock, abi, functionName: "getMinDelay" })) as bigint;
  await send(proposer, c.timelock, encodeFunctionData({ abi, functionName: "schedule", args: [c.promotionVotes, 0n, data, zero, salt, delay] }), 0n, `schedule the ${top.clubId} promotion round`);
  if (delay > 0n) await new Promise((r) => setTimeout(r, Number(delay) * 1000 + 2000));
  await send(proposer, c.timelock, encodeFunctionData({ abi, functionName: "execute", args: [c.promotionVotes, 0n, data, zero, salt] }), 0n, "open it");
  const n = (await pub.readContract({ address: c.promotionVotes, abi, functionName: "roundCount" })) as bigint;
  console.log(`DONE: promotion round ${n - 1n} is open for ${top.clubId} (7 days). You can close this window.`);
  process.exit(0);
}

if (import.meta.main) await main();
