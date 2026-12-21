import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { checkDeploy, codeMatch, maskImmutables, sameCode, splitMetadata, ARTIFACTS, type DeployRecord, type Artifact, type Reader } from "../scripts/check-deploy.ts";

/** Playbook 03 §3.2 step 5: the read-only live check must fail on any difference. */
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const keys = Object.keys(ARTIFACTS) as (keyof DeployRecord["contracts"])[];
const contracts = Object.fromEntries(keys.map((k, i) => [k, a(i + 1)])) as DeployRecord["contracts"];
const record: DeployRecord = { chainId: 46630, network: "test", commit: "abc1234", timelockDelaySeconds: 0, contracts, marketsListed: 2 };
const art = (k: string): Artifact => ({ object: `0x6080${Buffer.from(k).toString("hex")}000000000000` as Hex, immutableReferences: { "1": [{ start: 2 + k.length, length: 6 }] } });
const artifacts = Object.fromEntries(keys.map((k) => [k, art(k)])) as Record<keyof DeployRecord["contracts"], Artifact>;
const signers = { signerA: a(901), signerB: a(902), windowKeeper: a(903), proposer: a(904) };
const ROLE = { admin: "0x00", proposer: "0x01", executor: "0x02" };

/** a chain that matches the record, with overrides to break one thing at a time */
function chain(over: { code?: Partial<Record<string, Hex>>; wire?: Record<string, string>; delay?: bigint; listed?: boolean; stakeLock?: bigint; interval?: bigint; gap?: bigint; maintenance?: bigint; floor?: bigint } = {}): Reader {
  const c = contracts;
  const byAddr = new Map(keys.map((k) => [c[k].toLowerCase(), k]));
  const wires: Record<string, string> = {
    [`${c.perpEngine}.usdc`]: c.usdc, [`${c.perpEngine}.oracle`]: c.clubOracle, [`${c.perpEngine}.pool`]: c.liquidityPool, [`${c.perpEngine}.feeRecipient`]: c.feeRouter,
    [`${c.perpEngine}.staking`]: c.clbrStaking, [`${c.perpEngine}.owner`]: c.timelock, [`${c.liquidityPool}.usdc`]: c.usdc, [`${c.liquidityPool}.engine`]: c.perpEngine,
    [`${c.liquidityPool}.oracle`]: c.clubOracle, [`${c.clbrStaking}.clbr`]: c.clbrToken, [`${c.clbrStaking}.usdc`]: c.usdc, [`${c.feeRouter}.usdc`]: c.usdc,
    [`${c.feeRouter}.staking`]: c.clbrStaking, [`${c.feeRouter}.buybackAndBurn`]: c.buybackBurn, [`${c.buybackBurn}.usdc`]: c.usdc, [`${c.buybackBurn}.clbr`]: c.clbrToken,
    [`${c.promotionVotes}.staking`]: c.clbrStaking, [`${c.fanLeagues}.staking`]: c.clbrStaking, [`${c.clubOracle}.signerA`]: signers.signerA, [`${c.clubOracle}.signerB`]: signers.signerB,
    [`${c.liquidityPool}.windowKeeper`]: signers.windowKeeper, [`${c.clbrStaking}.owner`]: c.timelock, [`${c.promotionVotes}.owner`]: c.timelock, ...over.wire,
  };
  return {
    chainId: async () => 46630,
    code: async (addr) => {
      const k = byAddr.get(addr.toLowerCase())!;
      // live code: the build with different immutable values
      return over.code?.[k] ?? (`${artifacts[k].object.slice(0, -12)}abcdef123456` as Hex);
    },
    slot: async () => `0x${"0".repeat(24)}${c.perpEngineImplementation.slice(2)}` as Hex,
    read: async (addr, fn, args) => {
      if (fn === "getMinDelay") return over.delay ?? 0n;
      if (fn === "DEFAULT_ADMIN_ROLE") return ROLE.admin;
      if (fn === "PROPOSER_ROLE") return ROLE.proposer;
      if (fn === "EXECUTOR_ROLE") return ROLE.executor;
      if (fn === "hasRole") {
        const [role, who] = args as [string, string];
        if (role === ROLE.admin) return who === c.timelock;
        return who === signers.proposer;
      }
      if (fn === "markets") return [over.listed ?? true];
      if (fn === "MAX_MOVE_PCT") return 15n;
      if (fn === "MIN_POST_INTERVAL") return over.interval ?? 600n;
      if (fn === "MIN_UNLOCKED_GAP") return over.gap ?? 3600n;
      if (fn === "MAX_LOCK") return 518_400n;
      if (fn === "STAKE_LOCK") return over.stakeLock ?? 604_800n;
      if (fn === "MAX_TRACKED_WINDOWS") return 128n;
      if (fn === "MIN_NAV_PER_SHARE_INV") return 1_000_000_000_000n;
      if (fn === "maintenanceBps") return over.maintenance ?? 1500n;
      if (fn === "EXPOSURE_FLOOR_BPS") return over.floor ?? 10n;
      if (fn === "depositNav") return 1_000_000n;
      if (fn === "nav") return 1_000_000n;
      if (fn === "trackedWindows") return 3n;
      return wires[`${addr}.${fn}`];
    },
  };
}
const run = (r: Reader, rec = record) => checkDeploy({ record: rec, reader: r, artifacts, markets: ["fb:arsenal", "fb:chelsea"], expected: signers });
const fails = async (r: Reader, rec = record) => (await run(r, rec)).filter((l) => l.ok === false).map((l) => l.what);

describe("check-deploy", () => {
  test("immutables are masked; any other byte differs", () => {
    const x = art("pool");
    expect(sameCode(`${x.object.slice(0, -12)}ffffffffffff` as Hex, x)).toBe(true);
    expect(sameCode(`${x.object.slice(0, 8)}ff${x.object.slice(10)}` as Hex, x)).toBe(false);
    expect(sameCode("0x", x)).toBe(false);
    expect(maskImmutables("0xaabbccdd", { "1": [{ start: 1, length: 2 }] })).toBe("aa0000dd");
  });
  test("metadata: only the CBOR tail differing is told apart from a code change", () => {
    // runtime code "6001" + metadata "a1ff" with its 2-byte length 0x0002
    expect(splitMetadata("0x6001a1ff0002")).toEqual({ code: "6001", meta: "a1ff0002" });
    const a: Artifact = { object: "0x6001a1ff0002", immutableReferences: {} };
    expect(codeMatch("0x6001a1ff0002", a)).toBe("same");
    expect(codeMatch("0x6001a1ee0002", a)).toBe("metadata");
    expect(codeMatch("0x6002a1ee0002", a)).toBe("differs");
    expect(codeMatch("0x", a)).toBe("differs");
  });
  test("a metadata-only difference passes only when the record names its source tag", async () => {
    // ClubOracle built with a metadata tail; the live code has the same executable part and another tail
    const arts = { ...artifacts, clubOracle: { object: "0x6001a1ff0002" as Hex, immutableReferences: {} } };
    const base = chain();
    const r: Reader = { ...base, code: async (a) => (a === record.contracts.clubOracle ? "0x6001a1ee0002" : base.code(a)) };
    const go = (rec: DeployRecord) => checkDeploy({ record: rec, reader: r, artifacts: arts, markets: ["fb:arsenal", "fb:chelsea"], expected: signers });
    expect((await go(record)).find((l) => l.what === "code clubOracle")?.ok).toBe(false);
    const tagged = (await go({ ...record, sourceTag: "v0.0.0-test" })).find((l) => l.what === "code clubOracle");
    expect(tagged?.ok).toBe(true);
    expect(tagged?.detail).toContain("metadata from v0.0.0-test");
    // a change in the executable part never passes, tag or not
    const r2: Reader = { ...base, code: async (a) => (a === record.contracts.clubOracle ? "0x6002a1ee0002" : base.code(a)) };
    const bad = await checkDeploy({ record: { ...record, sourceTag: "v0.0.0-test" }, reader: r2, artifacts: arts, markets: ["fb:arsenal", "fb:chelsea"], expected: signers });
    expect(bad.find((l) => l.what === "code clubOracle")?.ok).toBe(false);
  });
  test("a deploy that matches the record passes every line", async () => {
    const lines = await run(chain());
    // a record written before N-111 has no roles: that one line is "not checked", nothing else
    expect(lines.filter((l) => l.ok !== true).map((l) => l.what)).toEqual(["role holders as recorded"]);
    const withRoles = await run(chain(), { ...record, roles: [{ role: "oracle signer A", contract: "clubOracle", read: "signerA()", holder: signers.signerA }] });
    expect(withRoles.filter((l) => l.ok !== true)).toEqual([]);
    expect(lines.length).toBeGreaterThan(40);
  });
  test("fails on changed code, a wrong wire, a wrong delay, a moved role, an unlisted market, another chain", async () => {
    expect(await fails(chain({ code: { liquidityPool: "0x6080dead" } }))).toEqual(["code liquidityPool"]);
    expect(await fails(chain({ wire: { [`${contracts.perpEngine}.feeRecipient`]: a(999) } }))).toEqual(["engine.feeRecipient = FeeRouter"]);
    expect(await fails(chain({ delay: 60n }))).toEqual(["timelock delay"]);
    expect(await fails(chain({ wire: { [`${contracts.clubOracle}.signerB`]: a(999) } }))).toEqual(["oracle signer B"]);
    expect(await fails(chain({ listed: false }))).toEqual(["markets listed"]);
    expect(await fails(chain({ stakeLock: 0n }))).toEqual(["oracle and staking limits"]);
    // the post interval is a deploy setting (N-105): checked against the record
    expect(await fails(chain({ interval: 30n }))).toEqual(["oracle and staking limits"]);
    expect(await fails(chain({ interval: 30n }), { ...record, minPostIntervalSeconds: 30 })).toEqual([]);
    // the lock gap is a deploy setting (N-109): checked against the record
    expect(await fails(chain({ gap: 60n }))).toEqual(["lock gap"]);
    expect(await fails(chain({ gap: 60n }), { ...record, minUnlockedGapSeconds: 60 })).toEqual([]);
    expect(await fails(chain(), { ...record, chainId: 99901 })).toEqual(["chain"]);
  });
  test("I-41: the maintenance margin must be at least the oracle's move per post, and the exposure floor 10 bps", async () => {
    expect(await fails(chain({ maintenance: 1000n }))).toEqual(["maintenance margin"]);
    expect(await fails(chain({ maintenance: 1500n }))).toEqual([]);
    expect(await fails(chain({ maintenance: 2500n }))).toEqual([]);
    expect(await fails(chain({ floor: 50n }))).toEqual(["LP exposure floor"]);
    const ok = (await run(chain())).find((l) => l.what === "maintenance margin");
    expect(ok?.detail).toContain("1500 bps");
  });
  test("a mainnet record must say 48 hours", async () => {
    const r = { ...chain({ delay: 0n }), chainId: async () => 99901 };
    expect(await fails(r, { ...record, chainId: 99901 })).toContain("mainnet timelock 48 hours");
    // and a 1-hour lock gap (N-109), in the record and on chain
    const g = { ...chain({ delay: 172_800n, gap: 60n }), chainId: async () => 99901 };
    expect(await fails(g, { ...record, chainId: 99901, minUnlockedGapSeconds: 60 })).toContain("mainnet lock gap 1 hour");
  });
  test("the committed 46630 record: contract addresses and the role holders the contracts expose, no other wallet detail (N-111)", () => {
    const p = join(import.meta.dir, "../contracts/deployments/46630.json");
    if (!existsSync(p)) return;
    const j = JSON.parse(readFileSync(p, "utf8"));
    expect(Object.keys(j.contracts).sort()).toEqual([...keys].sort());
    const holders = new Set(((j.roles ?? []) as { holder: string; label: string }[]).map((r) => r.holder.toLowerCase()));
    for (const r of (j.roles ?? []) as { label: string }[]) expect(["TimelockController", "contract", "key (EOA)"]).toContain(r.label);
    const text = readFileSync(p, "utf8").toLowerCase();
    for (const w of ["deployer", "pusher", "liquidator", "clubora-", "balance", "f" + "und", "robinhood", "rpc."]) expect(text).not.toContain(w);
    // a wallet of ours appears only as the holder of a role a contract exposes
    const wallets = join(import.meta.dir, "../.wallets");
    if (existsSync(wallets))
      for (const f of readdirSync(wallets)) {
        const w = readFileSync(join(wallets, f), "utf8").trim().toLowerCase();
        if (/^0x[0-9a-f]{40}$/.test(w) && !holders.has(w)) expect(text).not.toContain(w);
      }
  });
  test("role holders and compiler settings in the record are checked against the chain and the build (N-111)", async () => {
    const roles = [
      { role: "oracle signer B", contract: "clubOracle", read: "signerB()", holder: signers.signerB },
      { role: "timelock proposer", contract: "timelock", read: "hasRole(PROPOSER_ROLE)", holder: signers.proposer },
    ];
    const compiler = { solc: "0.8.28+commit.7893614a", optimizer: true, optimizerRuns: 200, evmVersion: "prague", viaIR: false };
    const withRoles = { ...record, roles, compiler };
    const go = (r: Reader, rec: DeployRecord, comp = compiler) => checkDeploy({ record: rec, reader: r, artifacts, markets: ["fb:arsenal", "fb:chelsea"], expected: signers, compiler: comp }).then((ls) => ls.filter((l) => l.ok === false).map((l) => l.what));
    expect(await go(chain(), withRoles)).toEqual([]);
    expect(await go(chain({ wire: { [`${contracts.clubOracle}.signerB`]: a(999) } }), withRoles)).toEqual(["oracle signer B", "role holders as recorded"]);
    expect(await go(chain(), { ...withRoles, roles: [{ ...roles[1]!, holder: a(998) }] })).toEqual(["role holders as recorded"]);
    expect(await go(chain(), withRoles, { ...compiler, optimizerRuns: 1000 })).toEqual(["compiler settings"]);
    // staking and votes owned by anything but the timelock fails (audit L-12)
    expect(await go(chain({ wire: { [`${contracts.clbrStaking}.owner`]: a(997) } }), withRoles)).toEqual(["staking and votes owner = Timelock"]);
  });
  test("no test deletes contracts/broadcast (it holds the real testnet deploy records)", () => {
    for (const f of readdirSync(import.meta.dir).filter((x) => x.endsWith(".ts")))
      expect(readFileSync(join(import.meta.dir, f), "utf8")).not.toMatch(/rmSync\(join\(CONTRACTS, "broadcast"\)/);
  });

  test("every function check-deploy reads is in its own ABI (N-114)", async () => {
    const src = await Bun.file("scripts/check-deploy.ts").text();
    const read = [...src.matchAll(/r\.read\([^,]+,\s*"([A-Za-z_]+)"/g)].map((m) => m[1]!);
    expect(read.length).toBeGreaterThan(10);
    for (const fn of new Set(read)) expect(src).toContain(`"function ${fn}(`);
  });
});

