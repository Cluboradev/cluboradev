import type { AbiEvent, Address, Hex, Log, PublicClient } from "viem";
import { encodeEventTopics, parseEventLogs } from "viem";
import type { KV } from "../infra/kv.ts";

/**
 * Log index (Elysium): every log of the deployment's contracts, kept in KV under each of its indexed
 * topics, with its block time. The API reads a wallet's history from here instead of scanning the whole
 * deployment range on every account load (that scan took 20 to 60 s on 46630). The worker keeps it
 * current every few seconds; the API reads only the blocks after the last indexed one from the chain.
 * The keys sit under the Elysium index prefix, so clearIndex (another deployment) clears them too.
 */
export interface StoredLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: string;
  blockHash: Hex;
  logIndex: number;
  transactionHash: Hex;
  transactionIndex: number;
  /** unix s */
  time: number;
}

const P = "clubora:idx:ely:logs:";
export const LK = {
  prefix: P,
  /** the last block fully indexed */
  last: `${P}last`,
  /** which deployment and contracts the index holds: "<chainId>:<addr,...>:<fromBlock>" */
  stamp: `${P}stamp`,
  /** when the last sync pass ended (ms) */
  syncedAt: `${P}syncedAt`,
  topic: (address: string, topic0: string, pos: number, value: string) => `${P}t:${address}:${topic0}:${pos}:${value}`.toLowerCase(),
};

/** a viem getLogs query, as the desk writes them */
export interface LogQuery {
  address: Address;
  event?: AbiEvent;
  events?: readonly AbiEvent[];
  args?: Record<string, unknown>;
  fromBlock?: bigint;
}

/** decoded logs, as viem's getLogs returns them, with the block time when the index knows it */
export type IndexedLog = Log<bigint, number, false> & { eventName: string; args: Record<string, unknown>; time?: number };

export class LogIndex {
  readonly addresses: Address[];
  readonly stampValue: string;
  constructor(
    private kv: KV,
    private client: PublicClient,
    chainId: number,
    addresses: (Address | undefined)[],
    private fromBlock: bigint,
    private window = 100_000n,
  ) {
    this.addresses = [...new Set(addresses.filter((a): a is Address => !!a).map((a) => a.toLowerCase() as Address))].sort();
    this.stampValue = `${chainId}:${this.addresses.join(",")}:${fromBlock}`;
  }

  /** Pulls the logs since the last indexed block. Returns how many logs were stored. */
  async sync(): Promise<number> {
    if ((await this.kv.get(LK.stamp)) !== this.stampValue) {
      for (const k of await this.kv.keys(P)) await this.kv.del(k);
      await this.kv.set(LK.stamp, this.stampValue);
    }
    const head = await this.client.getBlockNumber();
    let from = BigInt((await this.kv.get(LK.last)) ?? String(this.fromBlock - 1n)) + 1n;
    let n = 0;
    while (from <= head) {
      const to = from + this.window - 1n < head ? from + this.window - 1n : head;
      const logs = (await this.client.getLogs({ address: this.addresses, fromBlock: from, toBlock: to } as never)) as Log[];
      const times = await this.blockTimes([...new Set(logs.map((l) => l.blockNumber!))]);
      for (const l of logs) {
        const s: StoredLog = {
          address: l.address.toLowerCase() as Address,
          topics: l.topics as Hex[],
          data: l.data,
          blockNumber: String(l.blockNumber),
          blockHash: l.blockHash!,
          logIndex: l.logIndex!,
          transactionHash: l.transactionHash!,
          transactionIndex: l.transactionIndex!,
          time: times.get(l.blockNumber!)!,
        };
        const field = `${s.blockNumber}:${s.logIndex}`;
        for (let pos = 1; pos < s.topics.length; pos++) await this.kv.hset(LK.topic(s.address, s.topics[0]!, pos, s.topics[pos]!), field, JSON.stringify(s));
        n++;
      }
      await this.kv.set(LK.last, String(to));
      from = to + 1n;
    }
    await this.kv.set(LK.syncedAt, String(Date.now()));
    return n;
  }

  private async blockTimes(blocks: bigint[]) {
    const m = new Map<bigint, number>();
    for (let i = 0; i < blocks.length; i += 8) {
      const part = blocks.slice(i, i + 8);
      const got = await Promise.all(part.map((b) => this.client.getBlock({ blockNumber: b })));
      part.forEach((b, k) => m.set(b, Number(got[k]!.timestamp)));
    }
    return m;
  }

  /**
   * The logs a query asks for, up to the last indexed block, decoded and filtered as getLogs would.
   * null when the index can't answer it: not built for this deployment, a contract it doesn't follow,
   * or no argument that is an indexed topic of every event asked for.
   */
  async read(q: LogQuery): Promise<{ logs: IndexedLog[]; last: bigint; syncedAt: number } | null> {
    const events = q.events ?? (q.event ? [q.event] : []);
    const address = q.address.toLowerCase() as Address;
    if (!events.length || !q.args || !this.addresses.includes(address)) return null;
    const [stamp, lastRaw, syncedRaw] = await Promise.all([this.kv.get(LK.stamp), this.kv.get(LK.last), this.kv.get(LK.syncedAt)]);
    if (stamp !== this.stampValue || lastRaw === null) return null;
    const key = Object.keys(q.args).find((k) => events.every((e) => e.inputs.some((i) => i.name === k && i.indexed)));
    if (!key) return null;
    const values = Array.isArray(q.args[key]) ? (q.args[key] as unknown[]) : [q.args[key]];
    const keys: string[] = [];
    for (const e of events) {
      const pos = e.inputs.filter((i) => i.indexed).findIndex((i) => i.name === key) + 1;
      for (const v of values) {
        const t = encodeEventTopics({ abi: [e], eventName: e.name, args: { [key]: v } } as never) as (Hex | null)[];
        keys.push(LK.topic(address, t[0]!, pos, t[pos] as Hex));
      }
    }
    const byId = new Map<string, StoredLog>();
    for (const h of await Promise.all(keys.map((k) => this.kv.hgetall(k)))) for (const [f, v] of Object.entries(h)) byId.set(f, JSON.parse(v));
    const from = q.fromBlock ?? 0n;
    const raw = [...byId.values()]
      .filter((s) => BigInt(s.blockNumber) >= from)
      .sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || a.logIndex - b.logIndex)
      .map((s) => ({ ...s, blockNumber: BigInt(s.blockNumber), removed: false }));
    const logs = parseEventLogs({ abi: events, logs: raw as never, args: q.args as never, strict: true }) as unknown as IndexedLog[];
    return { logs, last: BigInt(lastRaw), syncedAt: Number(syncedRaw ?? 0) };
  }
}
