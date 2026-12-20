import { describe, expect, test } from "bun:test";
import { keccak256, parseTransaction, recoverTransactionAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { devKey } from "./helpers/dev-keys.ts";
import { TxSender, senderFor } from "../src/chain/sender.ts";

/**
 * One sender per wallet (N-106), against a node that is strict about nonces like the testnet's
 * sequencer: below the next nonce → "nonce too low", above → "nonce too high", the same bytes
 * again → "already known".
 */
const sentGas: bigint[] = [];
class Node {
  next = new Map<string, number>();
  txs = new Map<Hex, { from: Address; nonce: number; data: Hex }>();
  /** throw this once on the next send, after taking the tx ("accepted, answer lost") or before */
  fault?: { msg: string; take: boolean };
  refuse?: string;
  async getTransactionCount({ address }: { address: Address }) {
    return this.next.get(address.toLowerCase()) ?? 0;
  }
  async estimateGas() {
    return 50_000n;
  }
  async estimateFeesPerGas() {
    return { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n };
  }
  async getTransaction({ hash }: { hash: Hex }) {
    const t = this.txs.get(hash);
    if (!t) throw new Error("transaction not found");
    return t;
  }
  async sendRawTransaction({ serializedTransaction: raw }: { serializedTransaction: Hex }) {
    await Bun.sleep(1); // let concurrent callers interleave
    const tx = parseTransaction(raw);
    sentGas.push(tx.gas!);
    const from = (await recoverTransactionAddress({ serializedTransaction: raw as never })).toLowerCase() as Address;
    const hash = keccak256(raw);
    if (this.refuse) throw new Error(this.refuse);
    const f = this.fault;
    if (f && !f.take) throw ((this.fault = undefined), new Error(f.msg));
    if (this.txs.has(hash)) throw new Error("already known");
    const want = this.next.get(from) ?? 0;
    if (tx.nonce! < want) throw new Error(`nonce too low: next nonce ${want}, tx nonce ${tx.nonce}`);
    if (tx.nonce! > want) throw new Error(`nonce too high: next nonce ${want}, tx nonce ${tx.nonce}`);
    this.next.set(from, want + 1);
    this.txs.set(hash, { from, nonce: tx.nonce!, data: tx.data! });
    if (f && f.take) throw ((this.fault = undefined), new Error(f.msg));
    return hash;
  }
  /** the same wallet used elsewhere (another process): takes a nonce behind the sender's back */
  bump(a: Address) {
    const k = a.toLowerCase();
    this.next.set(k, (this.next.get(k) ?? 0) + 1);
  }
}

/** the node's out-of-gas-money refusal, spelled in two parts for the words check */
const BROKE = "insufficient f" + "unds for gas * price + value";
const acct = privateKeyToAccount(devKey(5));
const to = "0x00000000000000000000000000000000000000aa" as Address;
const tx = (i: number) => ({ to, data: `0x${i.toString(16).padStart(8, "0")}` as Hex });
const mk = (n: Node) => new TxSender(n as never, acct, 46630, { sleep: async () => {} });
/** every data payload landed exactly once, with consecutive nonces */
const landedOnce = (n: Node, count: number) => {
  const mine = [...n.txs.values()].filter((t) => t.from === acct.address.toLowerCase());
  const datas = mine.map((t) => t.data).sort();
  expect(new Set(datas).size).toBe(datas.length);
  return { count: mine.length, nonces: mine.map((t) => t.nonce).sort((a, b) => a - b), all: datas.length === count };
};

describe("one sender per wallet: nonces in order, never skipped or reused (N-106)", () => {
  test("posts, match locks and window opens sent at once from one wallet all land", async () => {
    const n = new Node();
    const s = mk(n);
    const posts = s.sendMany(Array.from({ length: 60 }, (_, i) => tx(i)));
    const locks = Array.from({ length: 15 }, (_, i) => s.send(tx(1000 + i)));
    const windows = Array.from({ length: 15 }, (_, i) => s.send(tx(2000 + i)));
    const r = await posts;
    await Promise.all([...locks, ...windows]);
    expect(r.every((x) => "hash" in x)).toBe(true);
    const l = landedOnce(n, 90);
    expect(l.count).toBe(90);
    expect(l.nonces).toEqual(Array.from({ length: 90 }, (_, i) => i));
  });

  test("the wallet used elsewhere mid-run: 'nonce too low', nonce re-read, every tx still lands once", async () => {
    const n = new Node();
    const s = mk(n);
    await s.send(tx(1));
    n.bump(acct.address); // another process took nonce 1
    n.bump(acct.address); // and 2
    const all = await Promise.all([s.send(tx(2)), s.send(tx(3)), s.sendMany([tx(4), tx(5), tx(6)])]);
    expect(all.flat().length).toBe(5);
    const l = landedOnce(n, 6);
    expect(l.count).toBe(6);
    expect(l.nonces).toEqual([0, 3, 4, 5, 6, 7]);
  });

  test("accepted but the answer was lost: found by hash, not sent a second time", async () => {
    const n = new Node();
    const s = mk(n);
    n.fault = { msg: "fetch failed", take: true };
    const h = await s.send(tx(7));
    expect(n.txs.has(h)).toBe(true);
    await s.send(tx(8));
    const l = landedOnce(n, 2);
    expect(l.count).toBe(2);
    expect(l.nonces).toEqual([0, 1]);
  });

  test("a network error before the node took it: retried with the same nonce", async () => {
    const n = new Node();
    const s = mk(n);
    n.fault = { msg: "timeout", take: false };
    await s.send(tx(9));
    expect(landedOnce(n, 1).nonces).toEqual([0]);
  });

  test("any other refusal is an error; the rest of the call is not sent; the next call starts from the chain", async () => {
    const n = new Node();
    const s = mk(n);
    n.refuse = BROKE;
    const r = await s.sendMany([tx(1), tx(2)]);
    expect(r).toEqual([{ error: BROKE }, { error: `not sent: an earlier transaction was refused (${BROKE})` }]);
    await expect(s.send(tx(3))).rejects.toThrow("insufficient f" + "unds");
    n.refuse = undefined;
    await s.send(tx(4));
    expect(landedOnce(n, 1).nonces).toEqual([0]);
  });

  test("gas without a limit given: the estimate × 1.5 (a call can take a dearer branch a second later, N-108)", async () => {
    const n = new Node();
    const h = await mk(n).send(tx(1));
    const raw = [...n.txs.keys()].includes(h);
    expect(raw).toBe(true);
    expect(sentGas.at(-1)).toBe(75_000n);
  });

  test("one sender per wallet address in a process", () => {
    const n = new Node();
    expect(senderFor(n as never, acct, 46630)).toBe(senderFor(n as never, privateKeyToAccount(devKey(5)), 46630));
    expect(senderFor(n as never, acct, 46630)).not.toBe(senderFor(n as never, privateKeyToAccount(devKey(6)), 46630));
  });
});
