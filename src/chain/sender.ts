import { keccak256, type Abi, type Address, type Hex, type LocalAccount, type PublicClient } from "viem";
import { revertName } from "./revert.ts";

/** the gas margin on every send, worker and POST /v1/orders alike: estimate × 1.5 (N-106, N-108) */
export const withGasMargin = (estimate: bigint): bigint => (estimate * 3n) / 2n;

/**
 * One transaction sender per wallet (N-106). Every transaction a wallet sends in this process
 * goes through its TxSender, one after another: the oracle pusher's posts, match locks and holds
 * share the pusher's sender; the window keeper and the liquidator have their own. The sender
 * keeps the next nonce itself, read from the chain ("pending") at start and again after any
 * refused or uncertain send, and moves it on only when the node has taken the transaction. So
 * no nonce is skipped and two transactions never get the same one.
 *
 * A refused send is retried: on "nonce too low" (another process used the wallet, or the node
 * was behind), "replacement underpriced", "nonce too high" and network errors, the sender reads
 * the pending nonce, checks by hash whether its own transaction got in after all (then it is
 * done, never sent twice), and signs it again with the fresh nonce. Fees and gas stay the same
 * across retries, so a transaction signed again with the same nonce is byte for byte the same
 * one ("already known" then counts as sent). Any other refusal (out of gas money, a revert at
 * gas estimation) is an error for the caller, after which nothing later in the same call is sent.
 */
export interface TxRequest {
  to: Address;
  data: Hex;
  /** gas limit; estimated (× 1.5) when absent */
  gas?: bigint;
  /** the target's ABI: a revert at gas estimation is reported by name ("BadLock()") */
  abi?: Abi | readonly unknown[];
}

export type SendResult = { hash: Hex; nonce: number } | { error: string };

type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
type Client = Pick<PublicClient, "getTransactionCount" | "estimateFeesPerGas" | "estimateGas" | "getTransaction" | "sendRawTransaction">;

export const SENDER = { attempts: 6, backoffMs: 400, batch: 25 } as const;

const NONCE_ERR = /nonce too low|nonce has already been used|nonce is too low|old nonce|nonce too high|replacement transaction underpriced|replacement fee too low|transaction underpriced/i;
const KNOWN_ERR = /already known|known transaction|already imported|alreadyknown|already in (the )?mempool|tx already exists/i;
const NET_ERR = /fetch failed|timed? ?out|timeout|econn|socket|network|eai_again|429|too many requests|rate limit|502|503|504|bad gateway|unavailable|no answer|aborted/i;

export const isKnown = (e: string) => KNOWN_ERR.test(e);
export const isRetryable = (e: string) => NONCE_ERR.test(e) || NET_ERR.test(e);

export class TxSender {
  readonly address: Address;
  private next?: number;
  private tail: Promise<unknown> = Promise.resolve();
  /** sends taken by the node, for logs and tests */
  sent = 0;

  constructor(
    private pc: Client,
    private account: LocalAccount,
    private chainId: number,
    private opts: { rpcUrl?: string; sleep?: (ms: number) => Promise<void>; log?: (m: string) => void } = {},
  ) {
    this.address = account.address;
  }

  /** runs `fn` after every earlier call on this sender has finished (one queue per wallet) */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async pending(): Promise<number> {
    return this.pc.getTransactionCount({ address: this.address, blockTag: "pending" });
  }

  /** one transaction; resolves when the node has taken it (not its receipt), throws if it never does */
  async send(tx: TxRequest): Promise<Hex> {
    const [r] = await this.sendMany([tx]);
    if (!r || "error" in r) throw new Error(r?.error ?? "not sent");
    return r.hash;
  }

  /**
   * Several transactions from this wallet, in order, with consecutive nonces, sent in JSON-RPC
   * batches of SENDER.batch when an RPC URL is set (one by one otherwise). Each result is a hash
   * or an error; after an error that is not retried, the rest of the call is not sent.
   */
  async sendMany(txs: TxRequest[]): Promise<SendResult[]> {
    if (!txs.length) return [];
    // gas estimates and fees are read before taking the queue (they need no nonce)
    const gas = await Promise.all(
      txs.map(async (t) => {
        if (t.gas) return t.gas;
        try {
          return withGasMargin(await this.pc.estimateGas({ account: this.address, to: t.to, data: t.data }));
        } catch (e) {
          const name = revertName(e, t.abi);
          throw new Error(name ? `reverts ${name} (at gas estimation, nothing sent)` : (e as Error).message.split("\n")[0]);
        }
      }),
    );
    const fees = (await this.pc.estimateFeesPerGas()) as Fees;
    return this.exclusive(() => this.drain(txs.map((t, i) => ({ to: t.to, data: t.data, gas: gas[i]! })), fees));
  }

  private async drain(txs: (TxRequest & { gas: bigint })[], fees: Fees): Promise<SendResult[]> {
    const out: SendResult[] = new Array(txs.length);
    /** last signed (nonce, hash) per tx, to find out after a failure whether it got in */
    const tried: ({ nonce: number; hash: Hex } | undefined)[] = new Array(txs.length);
    let queue = txs.map((_, i) => i);
    let attempts = 0;
    const sleep = this.opts.sleep ?? ((ms: number) => Bun.sleep(ms));
    while (queue.length) {
      if (this.next === undefined) {
        const p = await this.pending();
        // a transaction of ours signed with a nonce below the chain's pending one may be in already
        const confirmed: number[] = [];
        for (const i of queue) {
          const t = tried[i];
          if (t && t.nonce < p && (await this.pc.getTransaction({ hash: t.hash }).catch(() => null))) confirmed.push(i);
        }
        for (const i of confirmed) out[i] = { hash: tried[i]!.hash, nonce: tried[i]!.nonce };
        queue = queue.filter((i) => !confirmed.includes(i));
        this.next = p;
        if (!queue.length) break;
      }
      const group = queue.slice(0, SENDER.batch);
      const raws: Hex[] = [];
      for (const [k, i] of group.entries()) {
        const t = txs[i]!;
        const nonce = this.next + k;
        const raw = await this.account.signTransaction!({ type: "eip1559", chainId: this.chainId, to: t.to, data: t.data, gas: t.gas, nonce, ...fees });
        tried[i] = { nonce, hash: keccak256(raw) };
        raws.push(raw);
      }
      const res = await this.sendRaw(raws);
      let taken = 0;
      for (const [k, i] of group.entries()) {
        const r = res[k]!;
        if (r.hash || (r.error && isKnown(r.error))) {
          out[i] = { hash: tried[i]!.hash, nonce: tried[i]!.nonce };
          taken++;
        } else break;
      }
      this.next += taken;
      this.sent += taken;
      queue = queue.slice(taken);
      if (taken === group.length) continue;
      // refused: the nonce is re-read from the chain before anything else is signed
      const err = res[taken]!.error ?? "not sent";
      this.next = undefined;
      if (!isRetryable(err) || ++attempts >= SENDER.attempts) {
        out[queue[0]!] = { error: err };
        for (const i of queue.slice(1)) out[i] = { error: `not sent: an earlier transaction was refused (${err})` };
        return out;
      }
      this.opts.log?.(`[sender ${this.address.slice(0, 6)}…${this.address.slice(-4)}] ${err.split("\n")[0]}: nonce re-read, retry ${attempts}`);
      await sleep(SENDER.backoffMs * attempts);
    }
    return out;
  }

  private async sendRaw(raws: Hex[]): Promise<{ hash?: Hex; error?: string }[]> {
    const url = this.opts.rpcUrl;
    if (!url || raws.length === 1) {
      const out: { hash?: Hex; error?: string }[] = [];
      for (const r of raws) {
        try {
          out.push({ hash: await this.pc.sendRawTransaction({ serializedTransaction: r }) });
        } catch (e) {
          out.push({ error: errText(e) });
          break; // nothing after a refused one: its nonce would leave a gap
        }
      }
      while (out.length < raws.length) out.push({ error: "not sent" });
      return out;
    }
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(raws.map((r, id) => ({ jsonrpc: "2.0", id, method: "eth_sendRawTransaction", params: [r] }))),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json()) as { id: number; result?: Hex; error?: { message: string } }[] | { error?: { message: string } };
      if (!Array.isArray(body)) return raws.map(() => ({ error: body.error?.message ?? `HTTP ${res.status}` }));
      const by = new Map(body.map((b) => [b.id, b]));
      return raws.map((_, id) => {
        const b = by.get(id);
        return b?.result ? { hash: b.result } : { error: b?.error?.message ?? "no answer" };
      });
    } catch (e) {
      return raws.map(() => ({ error: errText(e) }));
    }
  }
}

function errText(e: unknown): string {
  const x = e as { details?: string; shortMessage?: string; message?: string };
  return [x.details, x.shortMessage, x.message].filter(Boolean).join(" | ").split("\n")[0] ?? String(e);
}

/**
 * One TxSender per wallet address and chain connection in this process (the worker uses one
 * connection, so one sender per wallet; a second connection to another node gets its own).
 */
const senders = new WeakMap<object, Map<string, TxSender>>();
export function senderFor(pc: Client, account: LocalAccount, chainId: number, opts: { rpcUrl?: string; log?: (m: string) => void } = {}): TxSender {
  const byPc = senders.get(pc) ?? (senders.set(pc, new Map()), senders.get(pc)!);
  const k = `${chainId}:${account.address.toLowerCase()}`;
  let s = byPc.get(k);
  if (!s) byPc.set(k, (s = new TxSender(pc, account, chainId, opts)));
  return s;
}
