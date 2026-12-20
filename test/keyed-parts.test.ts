import { describe, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { keyedParts, formatKeyedParts, loop, type KeyedInput } from "../src/services/keyed-parts.ts";
import { ElysiumOracleClient } from "../src/oracle/elysium.ts";
import { Publisher } from "../src/oracle/publisher.ts";
import { devKey } from "./helpers/dev-keys.ts";

/** N-089: the oracle pusher's passes, and the worker's start report of its keyed parts. */
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const P = "0x3333333333333333333333333333333333333333";
const base: KeyedInput = { dry: true, rpc: true, oracle: "0xo", pool: "0xp", engine: "0xe", accounts: { ORACLE_SIGNER_A: A, ORACLE_SIGNER_B: B, ELY_PUSHER: P, WINDOW_KEEPER: A, LIQUIDATOR: B }, missing: {} };
const part = (i: KeyedInput, n: string) => keyedParts(i).find((p) => p.name === n)!;

describe("start report: which keyed parts started and why", () => {
  test("dry run with every keystore: pusher records, keeper off, liquidator checks", () => {
    expect(keyedParts(base).map((p) => [p.name, p.started, p.mode])).toEqual([["oracle pusher", true, "dry run"], ["window keeper", false, "off"], ["liquidator", true, "checks only"]]);
    const text = formatKeyedParts(keyedParts(base));
    expect(text).toContain("oracle pusher  STARTED      [dry run] signs with 0x1111…1111 and 0x2222…2222");
    expect(text).toContain("window keeper  NOT STARTED  dry run: result windows are opened only with DRY_RUN=0");
  });
  test("live: all three, with their sending addresses", () => {
    expect(keyedParts({ ...base, dry: false }).map((p) => [p.name, p.mode])).toEqual([["oracle pusher", "live"], ["window keeper", "live"], ["liquidator", "live"]]);
  });
  test("reasons: a signer not set or with a wrong password, a missing sender, missing addresses", () => {
    expect(part({ ...base, accounts: { ...base.accounts, ORACLE_SIGNER_B: undefined } }, "oracle pusher")).toMatchObject({ started: false, why: "ORACLE_SIGNER_B_URL (signer B service) or ORACLE_SIGNER_B_KEYSTORE not set" });
    expect(part({ ...base, signerBRemote: "http://127.0.0.1:8788" }, "oracle pusher").why).toContain("signer B service at http://127.0.0.1:8788");
    expect(part({ ...base, accounts: { ...base.accounts, ORACLE_SIGNER_A: undefined }, missing: { ORACLE_SIGNER_A: "ORACLE_SIGNER_A: wrong keystore password" } }, "oracle pusher").why).toBe("ORACLE_SIGNER_A: wrong keystore password");
    expect(part({ ...base, dry: false, accounts: { ...base.accounts, ELY_PUSHER: undefined } }, "oracle pusher")).toMatchObject({ started: false });
    expect(part({ ...base, accounts: { ...base.accounts, ELY_PUSHER: undefined } }, "oracle pusher").started).toBe(true); // dry run needs no sender
    expect(part({ ...base, oracle: undefined }, "oracle pusher").why).toBe("ELYSIUM_ORACLE not set");
    expect(part({ ...base, dry: false, accounts: { ...base.accounts, LIQUIDATOR: undefined } }, "liquidator")).toMatchObject({ started: true, mode: "checks only" });
    expect(part({ ...base, rpc: false }, "liquidator")).toMatchObject({ started: false, why: "ELYSIUM_RPC_URL not set" });
  });
});

describe("pusher passes", () => {
  test("a pass never starts before the last one ended", async () => {
    let running = 0;
    let most = 0;
    let passes = 0;
    const stop = loop(async () => {
      running++;
      most = Math.max(most, running);
      passes++;
      await Bun.sleep(30); // slower than the interval
      running--;
    }, 1, "t");
    await Bun.sleep(200);
    stop();
    expect(most).toBe(1);
    expect(passes).toBeGreaterThan(2);
  });

  test("on-chain state (result id, price, post time) is read once per club, in parallel; later passes read nothing", async () => {
    let reads = 0;
    let inFlight = 0;
    let most = 0;
    const pc = {
      readContract: async (a: { functionName: string }) => {
        reads++;
        inFlight++;
        most = Math.max(most, inFlight);
        await Bun.sleep(20);
        inFlight--;
        return a.functionName === "priceOf" ? [0n, 0n, false] : 5n;
      },
    };
    const c = new ElysiumOracleClient({ chainId: 46630, oracle: "0x0000000000000000000000000000000000000001", signerA: privateKeyToAccount(devKey(1)), signerB: privateKeyToAccount(devKey(2)), publicClient: pc as never, dryRun: true });
    const clubs = Array.from({ length: 40 }, (_, i) => ({ clubId: `fb:c${i}`, px: 100 + i }));
    const t = Date.now();
    const r = await c.push(clubs);
    expect(r.ok).toHaveLength(40);
    expect(reads).toBe(80); // lastResultId + priceOf per club
    expect(most).toBe(16);
    expect(Date.now() - t).toBeLessThan(40 * 2 * 20); // not one after another
    const r2 = await c.push(clubs.map((x) => ({ ...x, px: x.px + 1 })));
    expect(reads).toBe(80);
    // ClubOracle's 10-minute interval (N-092): posted a moment ago, so this pass defers them all
    expect(r2.deferred).toHaveLength(40);
    expect(r2.ok).toHaveLength(0);
  });

  test("a live publisher starts from ClubOracle's prices: a fresh deployment gets every price on the first pass", async () => {
    const pc = { readContract: async (a: { functionName: string; args: [string] }) => (a.functionName === "priceOf" ? (a.args[0].endsWith("0") ? [0n, 0n, false] : [12_345_000_000n, 1n, false]) : 3n) };
    const c = new ElysiumOracleClient({ chainId: 46630, oracle: "0x0000000000000000000000000000000000000001", signerA: privateKeyToAccount(devKey(1)), signerB: privateKeyToAccount(devKey(2)), publicClient: pc as never, dryRun: true });
    const clubs = Array.from({ length: 20 }, (_, i) => `fb:c${i}`);
    const m = await c.publishedPrices(clubs);
    expect([...m.values()].every((v) => v === 123.45)).toBe(true);
    expect(m.size).toBeLessThan(20); // clubs with no price on chain are absent, so the publisher posts them
    expect(c.onchainLast.size).toBe(20); // the cache is filled: the next push reads nothing
  });

  test("a post is clamped to the exact on-chain 15% bound (N-092)", async () => {
    const { clampPx1e8 } = await import("../src/oracle/elysium.ts");
    expect(clampPx1e8(0n, 123n)).toBe(123n); // first post: free
    expect(clampPx1e8(100_00000000n, 200_00000000n)).toBe(115_00000000n);
    expect(clampPx1e8(100_00000000n, 1n)).toBe(85_00000000n);
    expect(clampPx1e8(333n, 1n)).toBe(284n); // rounds up, so 284 * 100 >= 333 * 85
    expect(284n * 100n >= 333n * 85n).toBe(true);
    expect(clampPx1e8(333n, 10_000n)).toBe(382n); // rounds down: 382 * 100 <= 333 * 115
  });

  test("results applied while the pusher was off are posted on its first pass; unchanged clubs are not", async () => {
    const pushed: { clubId: string; px: number }[] = [];
    const recorded: string[] = [];
    const p = new Publisher({
      venue: "ely",
      store: { lastPublished: async () => new Map([["fb:arsenal", 499.59], ["fb:chelsea", 300]]), record: async (rows) => void recorded.push(...rows.map((r) => `${r.clubId}:${r.status}`)) },
      client: { dryRun: true, push: async (u) => (pushed.push(...u), { ok: u.map((x) => x.clubId), failed: [] }) },
      truth: async () => new Map([["fb:arsenal", 441.43], ["fb:chelsea", 300], ["fb:inter", 363.86]]),
      clubs: async () => ["fb:arsenal", "fb:chelsea", "fb:inter"],
    });
    await p.step();
    expect(pushed).toEqual([{ clubId: "fb:arsenal", px: 441.43 }, { clubId: "fb:inter", px: 363.86 }]);
    expect(recorded).toEqual(["fb:arsenal:dry-run", "fb:inter:dry-run"]);
    expect(await p.step()).toEqual([]); // nothing changed since
  });
});

describe("live posts: batched raw sends, recorded per batch (N-090)", () => {
  test("the publisher records each batch as soon as it is done", async () => {
    const { PUSH_BATCH } = await import("../src/oracle/publisher.ts");
    const recorded: number[] = [];
    const clubs = Array.from({ length: PUSH_BATCH * 2 + 7 }, (_, i) => `fb:c${i}`);
    let calls = 0;
    const p = new Publisher({
      venue: "ely",
      store: { lastPublished: async () => new Map(), record: async (rows) => void recorded.push(rows.length) },
      client: { dryRun: false, push: async (u) => (calls++, { ok: u.map((x) => x.clubId), failed: [] }) },
      truth: async () => new Map(clubs.map((c, i) => [c, 100 + i])),
      clubs: async () => clubs,
    });
    const rows = await p.step();
    expect(calls).toBe(3);
    expect(recorded).toEqual([PUSH_BATCH, PUSH_BATCH, 7]);
    expect(rows.every((r) => r.status === "sent")).toBe(true);
  });

  test("raw posts go out in ordered JSON-RPC batches; nonce errors are retried, any other refusal stops the rest of the pass", async () => {
    const { SEND_BATCH } = await import("../src/oracle/elysium.ts");
    const batches: string[][] = [];
    let refuseAt = -1;
    let refusal = "nonce too low";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id: number; method: string; params: string[] }[];
        batches.push(body.map((b) => b.method));
        let n = batches.flat().length - body.length;
        return Response.json(body.map((b) => (n++ === refuseAt ? { jsonrpc: "2.0", id: b.id, error: { message: refusal } } : { jsonrpc: "2.0", id: b.id, result: `0x${(n).toString(16).padStart(64, "0")}` })));
      },
    });
    const pc = {
      readContract: async (a: { functionName: string }) => (a.functionName === "priceOf" ? [0n, 0n, false] : 0n),
      getTransactionCount: async () => 7,
      estimateFeesPerGas: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
      estimateContractGas: async () => 60_000n,
      waitForTransactionReceipt: async () => ({ status: "success" }),
    };
    const { TxSender } = await import("../src/chain/sender.ts");
    const mk = () => new ElysiumOracleClient({ sender: new TxSender(pc as never, privateKeyToAccount(devKey(3)), 46630, { rpcUrl: `http://127.0.0.1:${server.port}`, sleep: async () => {} }), chainId: 46630, oracle: "0x0000000000000000000000000000000000000001", signerA: privateKeyToAccount(devKey(1)), signerB: privateKeyToAccount(devKey(2)), wallet: { account: privateKeyToAccount(devKey(3)) } as never, publicClient: pc as never, rpcUrl: `http://127.0.0.1:${server.port}`, dryRun: false });
    try {
      const clubs = Array.from({ length: SEND_BATCH * 2 + 3 }, (_, i) => ({ clubId: `fb:c${i}`, px: 100 + i }));
      const r = await mk().push(clubs);
      expect(r.ok).toHaveLength(clubs.length);
      expect(batches.map((b) => b.length)).toEqual([SEND_BATCH, SEND_BATCH, 3]);
      expect(batches.flat().every((m) => m === "eth_sendRawTransaction")).toBe(true);
      // the 5th send is refused with "nonce too low": the nonce is re-read and the rest retried
      batches.length = 0;
      refuseAt = 4;
      const r2 = await mk().push(clubs);
      expect(r2.ok).toHaveLength(clubs.length);
      expect(batches[0]).toHaveLength(SEND_BATCH);
      // any other refusal: the 4 before it are posted, the rest waits for the next pass
      batches.length = 0;
      refusal = "insufficient f" + "unds for gas * price + value";
      const r3 = await mk().push(clubs);
      expect(r3.ok).toHaveLength(4);
      expect(r3.failed).toHaveLength(clubs.length - 4);
      expect(batches).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });
});
