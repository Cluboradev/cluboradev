import { describe, expect, test } from "bun:test";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryKV } from "../src/infra/kv.ts";
import { liquidityPoolAbi } from "../src/chain/abi.ts";
import { WITHDRAW_CURSOR_KEY, WITHDRAW_READS_PER_PASS, withdrawPass } from "../src/keepers/withdrawals.ts";

/** queued pool withdrawals pay out once their windows close (L-13, N-113) */
describe("withdrawal keeper", () => {
  const pool = "0x00000000000000000000000000000000000000bb";
  const setup = (reqs: { done: boolean; ready: boolean }[]) => {
    const kv = new MemoryKV();
    const sent: bigint[] = [];
    const reads: string[] = [];
    let refuse: string | undefined;
    let revertNext = 0;
    const throwFor = new Set<bigint>();
    const receipts = new Map<Hex, "success" | "reverted">();
    const pc = {
      readContract: async ({ functionName, args }: { functionName: string; args?: [bigint] }) => {
        reads.push(`${functionName}${args ? `(${args[0]})` : ""}`);
        if (functionName === "requestCount") return BigInt(reqs.length);
        const r = reqs[Number(args![0])]!;
        if (functionName === "requests") return ["0x00000000000000000000000000000000000000aa", 1n, 0n, r.done] as const;
        return r.ready;
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ status: receipts.get(hash)! }),
    };
    const sender = {
      sendMany: async (txs: { data: Hex }[]) =>
        txs.map((t) => {
          if (refuse) return { error: refuse };
          const id = decodeFunctionData({ abi: liquidityPoolAbi, data: t.data }).args![0] as bigint;
          // the real sender estimates every transaction first and throws on the first revert
          if (throwFor.has(id)) throw new Error("reverts ERC20InvalidReceiver (at gas estimation, nothing sent)");
          sent.push(id);
          const hash = `0x${sent.length.toString(16).padStart(64, "0")}` as Hex;
          receipts.set(hash, revertNext-- > 0 ? "reverted" : "success");
          return { hash, nonce: sent.length };
        }),
    };
    const pass = (dryRun = false) => withdrawPass({ kv, publicClient: pc as never, sender, pool, dryRun, log: () => {} });
    return { kv, pass, sent, reads, reqs, throwFor, refuse: (m?: string) => (refuse = m), revert: (k: number) => (revertNext = k) };
  };

  test("a ready request is processed; one still behind an open window waits", async () => {
    const t = setup([{ done: false, ready: true }, { done: false, ready: false }]);
    const r = await t.pass();
    expect(r).toEqual({ paid: ["0"], waiting: ["1"], failed: [] });
    expect(t.sent).toEqual([0n]);
    // the window closes: the next pass pays the second
    t.reqs[0]!.done = true;
    t.reqs[1]!.ready = true;
    expect((await t.pass()).paid).toEqual(["1"]);
  });

  test("the cursor skips requests already done, so a pass reads only the open ones", async () => {
    const t = setup([{ done: true, ready: false }, { done: true, ready: false }, { done: false, ready: false }]);
    await t.pass();
    expect(await t.kv.get(WITHDRAW_CURSOR_KEY)).toBe("2");
    t.reads.length = 0;
    await t.pass();
    expect(t.reads).toEqual(["requestCount", "requests(2)", "withdrawReady(2)"]);
  });

  test("a refused or reverted send is retried on the next pass", async () => {
    const t = setup([{ done: false, ready: true }]);
    t.refuse("nonce too low");
    expect((await t.pass()).failed).toEqual(["0"]);
    t.refuse();
    t.revert(1);
    expect((await t.pass()).failed).toEqual(["0"]);
    expect((await t.pass()).paid).toEqual(["0"]);
    expect(t.sent).toEqual([0n, 0n]);
  });

  test("L-33: one request refused at gas estimation does not stop the others being paid", async () => {
    const t = setup([{ done: false, ready: true }, { done: false, ready: true }, { done: false, ready: true }]);
    t.throwFor.add(1n);
    expect(await t.pass()).toEqual({ paid: ["0", "2"], waiting: [], failed: ["1"] });
    expect(t.sent).toEqual([0n, 2n]);
    // the cursor stays on the failed one, and it is tried again next pass
    expect(await t.kv.get(WITHDRAW_CURSOR_KEY)).toBe("0");
    t.reqs[0]!.done = t.reqs[2]!.done = true;
    t.throwFor.clear();
    expect((await t.pass()).paid).toEqual(["1"]);
  });

  test("M-4: a ready request behind 64 waiting ones is still paid (the scan goes past them)", async () => {
    const t = setup([...Array.from({ length: 64 }, () => ({ done: false, ready: false })), { done: false, ready: true }]);
    const r = await t.pass();
    expect(r.paid).toEqual(["64"]);
    expect(r.waiting).toHaveLength(64);
    expect(await t.kv.get(WITHDRAW_CURSOR_KEY)).toBe("0");
  });

  test("a pass reads at most WITHDRAW_READS_PER_PASS open requests", async () => {
    const t = setup(Array.from({ length: WITHDRAW_READS_PER_PASS + 10 }, () => ({ done: false, ready: false })));
    const r = await t.pass();
    expect(r.waiting).toHaveLength(WITHDRAW_READS_PER_PASS);
    expect(t.reads.filter((x) => x.startsWith("withdrawReady"))).toHaveLength(WITHDRAW_READS_PER_PASS);
  });

  test("dry run sends nothing", async () => {
    const t = setup([{ done: false, ready: true }]);
    expect((await t.pass(true)).paid).toEqual(["0"]);
    expect(t.sent).toEqual([]);
  });

  test("no requests: nothing read beyond the count", async () => {
    const t = setup([]);
    expect(await t.pass()).toEqual({ paid: [], waiting: [], failed: [] });
    expect(t.reads).toEqual(["requestCount"]);
  });
});
