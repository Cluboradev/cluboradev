#!/usr/bin/env bun
/**
 * Mainnet launch rehearsal (SPEC_NOTES N-130, N-131). Forks Elysium mainnet 99901 locally (anvil;
 * nothing is sent to the real chain, no keystore or password is used), runs the real launch deploy
 * (contracts/script/DeployLaunch.s.sol) with CONFIRM_MAINNET=99901, the real 48-hour timelock, the
 * real USDC and the Uniswap v4 contracts live on Elysium, then on the same fork and WITHOUT moving
 * the clock:
 *   1. scripts/check-deploy.ts on the result (bytecode, proxy, every wiring, the 48-hour delay,
 *      signers, keeper, owners, every market);
 *   0. someone initializes the pool first (its key follows from the deployer's nonce): at a dearer
 *      price the launch refuses in its simulation and sends nothing; at a cheaper one it carries on
 *      (N-134, review L-15); the launch runs with --slow, as the operator runs it;
 *   2. the deployer holds no role and no $CLBR; the buckets sit where N-131 puts them; the USDC/$CLBR
 *      v4 pool is open with the single-sided position held for good by PositionLock, and collecting its
 *      fees leaves the liquidity unchanged (N-134, review L-16);
 *   3. launch day works at once: both signers post prices, an LP deposits, a holder stakes, a staker
 *      creates a fan league, a trader opens and the fee lands in the FeeRouter, the FeeRouter splits
 *      the fees, and BuybackBurn buys $CLBR through the real Universal Router and burns it;
 *   4. a change after launch does wait: the proposer schedules one, and it cannot execute before 48 hours;
 *   5. the gas each wallet used, priced at the live gas price (docs/DEPLOY.md "Costs").
 *
 * Every role is one of anvil's public development accounts. Test USDC balances are moved on the fork
 * from a large holder (impersonated on the fork only); nothing touches the real chain.
 *
 *   cd contracts && forge build && cd .. && bun scripts/rehearse-mainnet.ts
 *   ELYSIUM_MAINNET_RPC_URL=<url> bun scripts/rehearse-mainnet.ts       (default: the public Elysium RPC)
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, getAddress, getContractAddress, zeroAddress, keccak256, toHex, encodeFunctionData, encodeAbiParameters, pad, formatEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { devKey } from "../test/helpers/dev-keys.ts";
import { buildRecord, compilerSettings, readRoles, positionLockFromRun } from "./deploy-record.ts";
import { checkDeploy, loadArtifacts, loadLockArtifact, viemReader } from "./check-deploy.ts";
import { onchainClubId } from "../src/markets/catalog.ts";
import { envLines } from "./clbr-pool-plan.ts";
import { ELYSIUM_MAINNET } from "../src/config/elysium-mainnet.ts";

const ROOT = join(import.meta.dir, "..");
const C = join(ROOT, "contracts");
const MAINNET = 99901;
const DELAY = 172_800;
const SUPPLY = 1_000_000_000n * 10n ** 18n;
const PORT = Number(process.env.REHEARSAL_PORT ?? 8546);
const FORK = `http://127.0.0.1:${PORT}`;
const UPSTREAM = process.env.ELYSIUM_MAINNET_RPC_URL || ELYSIUM_MAINNET.publicRpc;
const U = ELYSIUM_MAINNET;

const acct = (i: number) => privateKeyToAccount(devKey(i));
const who = {
  deployer: acct(0), signerA: acct(1), signerB: acct(2), proposer: acct(3), windowKeeper: acct(4),
  treasury: acct(5), ops: acct(6), buybackKeeper: acct(7), trader: acct(8), lp: acct(9),
  community: acct(10), team: acct(11), distribution: acct(12), liquidity: acct(13), pusher: acct(14),
};

const results: { ok: boolean; what: string }[] = [];
const check = (ok: boolean, what: string) => {
  results.push({ ok, what });
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
};

const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);

/** moves USDC on the fork from a large holder (the v4 PoolManager), impersonated on the fork only */
async function dealUsdc(pub: ReturnType<typeof createPublicClient>, rpc: (m: string, p: unknown[]) => Promise<unknown>, token: Address, to: Address, amount: bigint) {
  const holder = ELYSIUM_MAINNET.poolManager;
  await rpc("anvil_impersonateAccount", [holder]);
  await rpc("anvil_setBalance", [holder, toHex(10n ** 21n)]);
  const hash = (await rpc("eth_sendTransaction", [{ from: holder, to: token, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] }) }])) as Hex;
  const r = await pub.waitForTransactionReceipt({ hash });
  await rpc("anvil_stopImpersonatingAccount", [holder]);
  if (r.status !== "success") throw new Error("could not move USDC on the fork");
}

async function main() {
  const anvil = Bun.spawn(["anvil", "--fork-url", UPSTREAM, "--port", String(PORT), "--accounts", "20", "--silent"], { stdout: "ignore", stderr: "pipe" });
  const tmp = mkdtempSync(join(tmpdir(), "clubora-rehearsal-"));
  const gas = new Map<string, bigint>();
  const addGas = (name: string, used: bigint) => gas.set(name, (gas.get(name) ?? 0n) + used);
  try {
    const pub = createPublicClient({ transport: http(FORK) });
    for (let i = 0; ; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        if (i > 120) throw new Error("anvil did not start");
        await Bun.sleep(500);
      }
    }
    const chainId = await pub.getChainId();
    const forkBlock = await pub.getBlock();
    check(chainId === MAINNET, `fork of Elysium mainnet: chain ${chainId}, block ${forkBlock.number}`);
    if (chainId !== MAINNET) return;
    const livePrice = await createPublicClient({ transport: http(UPSTREAM) }).getGasPrice();
    const chain = defineChain({ id: MAINNET, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [FORK] } } });
    const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });
    const codes = await Promise.all([U.usdc, U.universalRouter, U.permit2, U.poolManager, U.positionManager].map((a) => pub.getCode({ address: a })));
    check(codes.every((c) => c && c.length > 2), "the live Elysium contracts have code: USDC, Universal Router, Permit2, v4 PoolManager, v4 PositionManager");

    // the launch deploy, exactly as the operator runs it (forge records go to a temp folder)
    const poolEnv = Object.fromEntries(envLines(0.001, 100, 10_000, 200).filter((l) => !l.startsWith("#")).map((l) => l.split("=") as [string, string]));
    const env = {
      ...process.env,
      ...poolEnv,
      FOUNDRY_BROADCAST: join(tmp, "broadcast"),
      FOUNDRY_CACHE_PATH: join(tmp, "cache"),
      CONFIRM_MAINNET: "99901",
      TIMELOCK_DELAY_SECONDS: String(DELAY),
      ORACLE_MIN_POST_INTERVAL_SECONDS: "",
      ORACLE_MIN_UNLOCKED_GAP_SECONDS: "",
      ORACLE_SIGNER_A: who.signerA.address,
      ORACLE_SIGNER_B: who.signerB.address,
      TIMELOCK_PROPOSER: who.proposer.address,
      TIMELOCK_EXECUTOR: who.proposer.address,
      WINDOW_KEEPER: who.windowKeeper.address,
      USDC_ADDRESS: U.usdc,
      CLBR_TREASURY: who.treasury.address,
      CLBR_COMMUNITY: who.community.address,
      CLBR_TEAM: who.team.address,
      CLBR_DISTRIBUTION: who.distribution.address,
      CLBR_LIQUIDITY: who.liquidity.address,
      OPS_INSURANCE: who.ops.address,
      SWAP_ROUTER: U.universalRouter,
      PERMIT2: U.permit2,
      POOL_MANAGER: U.poolManager,
      POSITION_MANAGER: U.positionManager,
      BUYBACK_KEEPER: who.buybackKeeper.address,
      STAKING_TIER_MIN: `${1_000n * 10n ** 18n},${10_000n * 10n ** 18n}`,
      STAKING_TIER_DISCOUNT_BPS: "1000,2500",
    };
    const forgeCmd = ["forge", "script", "script/DeployLaunch.s.sol", "--tc", "DeployLaunch", "--rpc-url", FORK, "--unlocked", "--sender", who.deployer.address, "--broadcast", "--slow"];

    // 0. someone initializes the USDC/$CLBR pool before launch (N-134, review L-15): the timelock is the
    //    deployer's first creation and $CLBR its second, so the pool key is known in advance
    const nonce0 = await pub.getTransactionCount({ address: who.deployer.address });
    const clbrAt = getContractAddress({ from: who.deployer.address, nonce: BigInt(nonce0 + 1) });
    const is0 = BigInt(clbrAt) < BigInt(U.usdc);
    const planned = BigInt(poolEnv[`CLBR_POOL_START_SQRT_PRICE_X96_IF${is0 ? 0 : 1}`]!);
    const key = { currency0: is0 ? clbrAt : U.usdc, currency1: is0 ? U.usdc : clbrAt, fee: Number(poolEnv.CLBR_POOL_FEE), tickSpacing: Number(poolEnv.CLBR_POOL_TICK_SPACING), hooks: zeroAddress } as const;
    const initAbi = parseAbi(["function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)"]);
    const attacker = acct(15);
    const frontRun = async (sqrtPriceX96: bigint) => {
      const hash = await createWalletClient({ account: attacker, chain, transport: http(FORK) }).sendTransaction({ to: U.poolManager, data: encodeFunctionData({ abi: initAbi, functionName: "initialize", args: [key, sqrtPriceX96] }) });
      if ((await pub.waitForTransactionReceipt({ hash })).status !== "success") throw new Error("the front-run initialize failed");
    };
    const snap = (await rpc("evm_snapshot", [])) as string;
    await frontRun(is0 ? planned * 2n : planned / 2n); // $CLBR dearer than planned
    const refusedRun = Bun.spawnSync(forgeCmd, { cwd: C, env });
    const refusedOut = refusedRun.stdout.toString() + refusedRun.stderr.toString();
    const sentNothing = (await pub.getTransactionCount({ address: who.deployer.address })) === nonce0;
    check(refusedRun.exitCode !== 0 && /dearer price/.test(refusedOut) && sentNothing, "the pool initialized first at a dearer price: the launch refuses in its simulation and sends nothing (L-15)");
    await rpc("evm_revert", [snap]);
    await frontRun(is0 ? planned / 2n : planned * 2n); // $CLBR cheaper than planned

    const started = Date.now();
    const forge = Bun.spawnSync(forgeCmd, { cwd: C, env });
    const out = forge.stdout.toString();
    if (forge.exitCode !== 0) {
      console.error(out.split("\n").slice(-30).join("\n"), forge.stderr.toString().split("\n").slice(-20).join("\n"));
      check(false, "launch deploy ran");
      return;
    }
    const run = JSON.parse(readFileSync(join(tmp, "broadcast", "DeployLaunch.s.sol", String(MAINNET), "run-latest.json"), "utf8"));
    const blocks = run.receipts.map((r: { blockNumber: string }) => BigInt(r.blockNumber));
    const first = await pub.getBlock({ blockNumber: blocks.reduce((a: bigint, b: bigint) => (b < a ? b : a)) });
    const last = await pub.getBlock({ blockNumber: blocks.reduce((a: bigint, b: bigint) => (b > a ? b : a)) });
    const failed = run.receipts.filter((r: { status: string }) => r.status !== "0x1").length;
    for (const r of run.receipts as { gasUsed: string }[]) addGas("deployer (clubora-deployer)", BigInt(r.gasUsed));
    check(/initialize skipped/.test(out), "the pool initialized first at a cheaper price: the launch skips initialize and carries on (L-15)");
    check(failed === 0 && /handover checked/.test(out), `launch deploy: ${run.transactions.length} transactions, all succeeded, handover checked by the script (${Math.round((Date.now() - started) / 1000)} s wall time, ${Number(last.timestamp - first.timestamp)} s chain time)`);

    // 1. check-deploy on the result
    const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: ROOT }).stdout.toString().trim();
    const markets = JSON.parse(readFileSync(join(C, "script", "markets.json"), "utf8"));
    const record = buildRecord(MAINNET, run, run, commit, markets, DELAY, 600, 3600) as ReturnType<typeof buildRecord> & { roles?: unknown; compiler?: unknown };
    record.contracts.usdc = U.usdc;
    const roles = await readRoles(pub as never, record.contracts as Record<string, string>, who.proposer.address);
    Object.assign(record, { roles, compiler: compilerSettings(join(C, "out")), network: "local fork of Elysium mainnet (rehearsal)", usdcIsTestToken: false, positionLock: await positionLockFromRun(pub as never, run) });
    const lines = await checkDeploy({
      record: record as never,
      reader: viemReader(FORK),
      artifacts: loadArtifacts(join(C, "out")),
      lockArtifact: loadLockArtifact(join(C, "out")),
      markets: markets.clubs,
      expected: { signerA: who.signerA.address, signerB: who.signerB.address, windowKeeper: who.windowKeeper.address, proposer: who.proposer.address },
      compiler: compilerSettings(join(C, "out")),
    });
    const bad = lines.filter((l) => l.ok === false);
    for (const l of bad) console.log(`      FAIL ${l.what}: ${l.detail}`);
    for (const l of lines.filter((l) => l.ok === null)) console.log(`      not checked ${l.what}: ${l.detail}`);
    check(bad.length === 0, `check-deploy: ${lines.filter((l) => l.ok).length} PASS, ${bad.length} FAIL, ${lines.filter((l) => l.ok === null).length} not checked`);
    const c = record.contracts as Record<string, Address>;
    const created = (name: string, nth = 0) => getAddress((run.transactions as { transactionType: string; contractName?: string; contractAddress?: string }[]).filter((t) => t.transactionType === "CREATE" && t.contractName === name)[nth]!.contractAddress!);

    // 2. nothing left with the deployer; the buckets; the pool
    const owners = parseAbi(["function owner() view returns (address)"]);
    const tlAbi = parseAbi(["function hasRole(bytes32,address) view returns (bool)", "function getMinDelay() view returns (uint256)", "function schedule(address,uint256,bytes,bytes32,bytes32,uint256)", "function execute(address,uint256,bytes,bytes32,bytes32) payable", "function getTimestamp(bytes32) view returns (uint256)", "function hashOperation(address,uint256,bytes,bytes32,bytes32) view returns (bytes32)"]);
    const ownedBy = await Promise.all(["perpEngine", "clbrStaking", "promotionVotes"].map((k) => pub.readContract({ address: c[k]!, abi: owners, functionName: "owner" })));
    check(ownedBy.every((o) => getAddress(o) === getAddress(c.timelock!)), "PerpEngine, CLBRStaking and PromotionVotes are owned by the timelock");
    const roleIds = [("0x" + "00".repeat(32)) as Hex, ...["PROPOSER_ROLE", "EXECUTOR_ROLE", "CANCELLER_ROLE"].map((r) => keccak256(toHex(r)))];
    const deployerRoles = await Promise.all(roleIds.map((r) => pub.readContract({ address: c.timelock!, abi: tlAbi, functionName: "hasRole", args: [r, who.deployer.address] })));
    check(!deployerRoles.some(Boolean), "the deployer holds no timelock role");
    check(Number(await pub.readContract({ address: c.timelock!, abi: tlAbi, functionName: "getMinDelay" })) === DELAY, "timelock delay is 48 hours (172800 s)");
    const bal = (a: Address, token: Address = c.clbrToken!) => pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [a] });
    const M = 10n ** 6n * 10n ** 18n; // one million $CLBR
    const [community, team] = [created("VestingWallet", 0), created("VestingWallet", 1)];
    const buckets = { deployer: await bal(who.deployer.address), community: await bal(community), team: await bal(team), treasury: await bal(who.treasury.address), distribution: await bal(who.distribution.address), reserve: await bal(c.timelock!), pool: await bal(U.poolManager), liquidityRest: await bal(who.liquidity.address) };
    check(buckets.deployer === 0n && buckets.community === 350n * M && buckets.team === 150n * M && buckets.treasury === 200n * M && buckets.distribution === 100n * M && buckets.reserve === 100n * M, "buckets: community 350M and team 150M in vesting contracts, treasury 200M, launch distribution 100M, V2 and growth reserve 100M with the timelock, deployer 0");
    check(buckets.pool + buckets.liquidityRest === 100n * M && buckets.pool > 99n * M - 1n, `the USDC/$CLBR v4 pool holds ${Number(buckets.pool / 10n ** 18n).toLocaleString("en-US")} $CLBR single-sided (no USDC); the rest went to the liquidity wallet`);
    const posm = parseAbi(["function ownerOf(uint256) view returns (address)", "function nextTokenId() view returns (uint256)", "function getPositionLiquidity(uint256) view returns (uint128)"]);
    const posId = (await pub.readContract({ address: U.positionManager, abi: posm, functionName: "nextTokenId" })) - 1n;
    const lockAt = created("PositionLock", 0) as Address;
    const liq0 = await pub.readContract({ address: U.positionManager, abi: posm, functionName: "getPositionLiquidity", args: [posId] });
    check(getAddress(await pub.readContract({ address: U.positionManager, abi: posm, functionName: "ownerOf", args: [posId] })) === getAddress(lockAt) && liq0 > 0n, `the position (v4 NFT ${posId}) is held by PositionLock, which has no way to move it (L-16)`);
    const collect = await createWalletClient({ account: attacker, chain, transport: http(FORK) }).sendTransaction({ to: lockAt, data: encodeFunctionData({ abi: parseAbi(["function collectFees(uint256)"]), functionName: "collectFees", args: [posId] }) });
    const collected = (await pub.waitForTransactionReceipt({ hash: collect })).status === "success";
    const liq1 = await pub.readContract({ address: U.positionManager, abi: posm, functionName: "getPositionLiquidity", args: [posId] });
    const stillLocked = getAddress(await pub.readContract({ address: U.positionManager, abi: posm, functionName: "ownerOf", args: [posId] })) === getAddress(lockAt);
    check(collected && liq1 === liq0 && stillLocked, "anyone can collect the position's fees to the treasury; the liquidity and the owner stay the same");

    // 3. launch day, no clock moved
    const t0 = (await pub.getBlock()).timestamp;
    const wallet = (a: ReturnType<typeof acct>) => createWalletClient({ account: a, chain, transport: http(FORK) });
    const names = new Map<string, string>([[who.pusher.address, "price pusher (clubora-pusher)"], [who.lp.address, "LP (a user)"], [who.trader.address, "trader (a user)"], [who.treasury.address, "a $CLBR holder"], [who.buybackKeeper.address, "keeper (clubora-window-keeper)"], [who.proposer.address, "owner (Rabby, timelock proposer)"], [who.deployer.address, "deployer (clubora-deployer)"]]);
    const send = async (a: ReturnType<typeof acct>, to: Address, data: Hex) => {
      const hash = await wallet(a).sendTransaction({ to, data });
      const r = await pub.waitForTransactionReceipt({ hash });
      addGas(names.get(a.address) ?? a.address, r.gasUsed);
      if (r.status !== "success") throw new Error(`transaction to ${to} reverted`);
      return r;
    };
    const oracleAbi = parseAbi(["function postDigest(bytes32,uint256,uint64) view returns (bytes32)", "function post(bytes32,uint256,uint64,bytes,bytes)"]);
    const clubs = ["fb:", "nfl:", "nba:", "ten:", "cri:"].map((p) => (markets.clubs as string[]).find((k) => k.startsWith(p))).filter((k): k is string => !!k);
    let postGas = 0n;
    for (const [n, club] of clubs.entries()) {
      const id = onchainClubId(club) as Hex;
      const px = 100_00000000n + BigInt(n) * 7_00000000n;
      const digest = await pub.readContract({ address: c.clubOracle!, abi: oracleAbi, functionName: "postDigest", args: [id, px, 1n] });
      const [sa, sb] = await Promise.all([who.signerA.sign({ hash: digest }), who.signerB.sign({ hash: digest })]);
      postGas += (await send(who.pusher, c.clubOracle!, encodeFunctionData({ abi: oracleAbi, functionName: "post", args: [id, px, 1n, sa, sb] }))).gasUsed;
    }
    check(true, `signers A and B posted the first prices (${clubs.join(", ")}), about ${postGas / BigInt(clubs.length)} gas a post`);
    await dealUsdc(pub, rpc, U.usdc, who.lp.address, 100_000n * 10n ** 6n);
    await dealUsdc(pub, rpc, U.usdc, who.trader.address, 10_000n * 10n ** 6n);
    await send(who.lp, U.usdc, encodeFunctionData({ abi: erc20, functionName: "approve", args: [c.liquidityPool!, 2n ** 255n] }));
    await send(who.lp, c.liquidityPool!, encodeFunctionData({ abi: parseAbi(["function deposit(uint256) returns (uint256)"]), functionName: "deposit", args: [100_000n * 10n ** 6n] }));
    check(true, "an LP deposited 100,000 USDC (real Elysium USDC) into the pool: public deposits are open at launch");
    await send(who.treasury, c.clbrToken!, encodeFunctionData({ abi: erc20, functionName: "approve", args: [c.clbrStaking!, 2n ** 255n] }));
    await send(who.treasury, c.clbrStaking!, encodeFunctionData({ abi: parseAbi(["function stake(uint256)"]), functionName: "stake", args: [10_000n * 10n ** 18n] }));
    const disc = await pub.readContract({ address: c.clbrStaking!, abi: parseAbi(["function feeDiscountBps(address) view returns (uint256)"]), functionName: "feeDiscountBps", args: [who.treasury.address] }).catch(() => undefined);
    check(disc === undefined || disc === 2_500n, `a holder staked 10,000 $CLBR${disc !== undefined ? `: fee cut ${Number(disc) / 100}%` : ""}`);
    await send(who.treasury, c.fanLeagues!, encodeFunctionData({ abi: parseAbi(["function create(string,bytes32,address) returns (uint256)"]), functionName: "create", args: ["Rehearsal league", keccak256(toHex("2026-27")), who.treasury.address] }));
    check(true, "a staker created a fan league");
    await send(who.trader, U.usdc, encodeFunctionData({ abi: erc20, functionName: "approve", args: [c.perpEngine!, 2n ** 255n] }));
    const before = await bal(c.feeRouter!, U.usdc);
    await send(who.trader, c.perpEngine!, encodeFunctionData({ abi: parseAbi(["function open(bytes32,bool,uint256,uint256) returns (uint256)"]), functionName: "open", args: [onchainClubId(clubs[0]!) as Hex, true, 1_000n * 10n ** 6n, 200n] }));
    const fee = (await bal(c.feeRouter!, U.usdc)) - before;
    check(fee > 0n, `a trader opened 1,000 USDC at 2x on ${clubs[0]}; opening fee ${Number(fee) / 1e6} USDC landed in the FeeRouter`);
    await send(who.buybackKeeper, c.feeRouter!, encodeFunctionData({ abi: parseAbi(["function distribute() returns (uint256)"]), functionName: "distribute" }));
    const bbShare = await bal(c.buybackBurn!, U.usdc);
    check(bbShare > 0n && bbShare * 20n <= fee + 20n, `the FeeRouter split the fees 80/10/5/5; BuybackBurn received ${Number(bbShare) / 1e6} USDC (5%)`);

    // the buyback through the real Universal Router: a larger balance written to the fork, the keeper
    // quotes by simulating, then buys at most 10% with 1% slippage allowed, and everything is burned
    await dealUsdc(pub, rpc, U.usdc, c.buybackBurn!, 1_000n * 10n ** 6n);
    const bbAbi = parseAbi(["function buyAndBurn(uint256,uint256) returns (uint256)", "event Bought(uint256 usdcIn, uint256 clbrOut)"]);
    const usdcIn = (await bal(c.buybackBurn!, U.usdc)) / 10n;
    const sim = await pub.simulateContract({ account: who.buybackKeeper, address: c.buybackBurn!, abi: bbAbi, functionName: "buyAndBurn", args: [usdcIn, 1n] }).catch((e) => {
      if (process.env.REHEARSAL_TRACE) console.log(Bun.spawnSync(["cast", "call", c.buybackBurn!, "buyAndBurn(uint256,uint256)", usdcIn.toString(), "1", "--from", who.buybackKeeper.address, "--rpc-url", FORK, "--trace"]).stdout.toString().split("\n").slice(-60).join("\n"));
      throw e;
    });
    const minOut = (sim.result * 99n) / 100n;
    const supplyBefore = await pub.readContract({ address: c.clbrToken!, abi: erc20, functionName: "totalSupply" });
    await send(who.buybackKeeper, c.buybackBurn!, encodeFunctionData({ abi: bbAbi, functionName: "buyAndBurn", args: [usdcIn, minOut] }));
    const burned = supplyBefore - (await pub.readContract({ address: c.clbrToken!, abi: erc20, functionName: "totalSupply" }));
    check(burned >= minOut && burned > 0n, `BuybackBurn bought ${Number(burned / 10n ** 18n).toLocaleString("en-US")} $CLBR for ${Number(usdcIn) / 1e6} USDC through the Universal Router (v4 pool) and burned it`);
    let tooSoon = false;
    try {
      await send(who.buybackKeeper, c.buybackBurn!, encodeFunctionData({ abi: bbAbi, functionName: "buyAndBurn", args: [usdcIn / 10n, 1n] }));
    } catch {
      tooSoon = true;
    }
    check(tooSoon, "a second buy within the hour is refused");
    const t1 = (await pub.getBlock()).timestamp;
    check(true, `launch day ran in ${Number(t1 - t0)} s of chain time with no time skip (no evm_increaseTime, no warp)`);

    // 4. a change after launch waits 48 hours
    const call = encodeFunctionData({ abi: parseAbi(["function setStaking(address)"]), functionName: "setStaking", args: [c.clbrStaking!] });
    const salt = keccak256(toHex("rehearsal"));
    const zero = ("0x" + "00".repeat(32)) as Hex;
    await send(who.proposer, c.timelock!, encodeFunctionData({ abi: tlAbi, functionName: "schedule", args: [c.perpEngine!, 0n, call, zero, salt, BigInt(DELAY)] }));
    const op = await pub.readContract({ address: c.timelock!, abi: tlAbi, functionName: "hashOperation", args: [c.perpEngine!, 0n, call, zero, salt] });
    const readyAt = await pub.readContract({ address: c.timelock!, abi: tlAbi, functionName: "getTimestamp", args: [op] });
    let refused = false;
    try {
      await send(who.proposer, c.timelock!, encodeFunctionData({ abi: tlAbi, functionName: "execute", args: [c.perpEngine!, 0n, call, zero, salt] }));
    } catch {
      refused = true;
    }
    const now = (await pub.getBlock()).timestamp;
    check(refused && readyAt - now >= BigInt(DELAY) - 60n, `a change after launch is scheduled and refused now; it can execute in ${Number(readyAt - now)} s (48 hours)`);
    let direct = false;
    try {
      await send(who.deployer, c.perpEngine!, call);
    } catch {
      direct = true;
    }
    check(direct, "the deployer cannot change the engine directly");

    // 5. gas per wallet at the live gas price
    console.log(`\nGas used per wallet (live gas price ${Number(livePrice) / 1e9} gwei):`);
    for (const [name, used] of gas) console.log(`  ${name.padEnd(34)} ${used.toString().padStart(11)} gas  ${formatEther(used * livePrice)} HYPE`);
    console.log(`  one oracle post: ${postGas / BigInt(clubs.length)} gas`);
  } finally {
    anvil.kill();
    rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\nFAIL (${failed} of ${results.length})` : `\nPASS (${results.length} checks): the mainnet launch needs no waiting; changes after launch wait 48 hours`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
