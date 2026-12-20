import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type Address, type Hex } from "viem";
import { MemoryKV } from "../src/infra/kv.ts";
import { LogIndex, LK } from "../src/indexer/logs.ts";
import { DeskReader, type DeskDeps } from "../src/api/desk.ts";

const OPENED = parseAbiItem("event Opened(uint256 indexed posId, address indexed owner, bytes32 indexed clubId, bool long, uint256 collateral, uint256 size, uint256 notional, uint256 fee)");
const CLOSED = parseAbiItem("event Closed(uint256 indexed posId, int256 equity, uint256 paid)");
const QUEUED = parseAbiItem("event CloseQueued(uint256 indexed posId, address indexed owner, bytes32 indexed clubId)");
const ENGINE = "0x00000000000000000000000000000000000000e1" as Address;
const POOL = "0x00000000000000000000000000000000000000b2" as Address;
const ALICE = "0x000000000000000000000000000000000000a11c" as Address;
const BOB = "0x0000000000000000000000000000000000000b0b" as Address;
const CLUB = `0x${"cc".repeat(32)}` as Hex;

let li = 0;
function log(block: bigint, topics: Hex[], data: Hex) {
  return { address: ENGINE, topics, data, blockNumber: block, blockHash: `0x${block.toString(16).padStart(64, "0")}` as Hex, logIndex: li++, transactionHash: `0x${(1000n + block).toString(16).padStart(64, "0")}` as Hex, transactionIndex: 0, removed: false };
}
const opened = (block: bigint, posId: bigint, owner: Address) =>
  log(block, encodeEventTopics({ abi: [OPENED], args: { posId, owner, clubId: CLUB } }) as Hex[], encodeAbiParameters([{ type: "bool" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [true, 100n, 5n, 300n, 1n]));
const closed = (block: bigint, posId: bigint) => log(block, encodeEventTopics({ abi: [CLOSED], args: { posId } }) as Hex[], encodeAbiParameters([{ type: "int256" }, { type: "uint256" }], [90n, 90n]));
const queued = (block: bigint, posId: bigint, owner: Address) => log(block, encodeEventTopics({ abi: [QUEUED], args: { posId, owner, clubId: CLUB } }) as Hex[], "0x");

function chain(head: bigint) {
  const st = { head, logs: [] as ReturnType<typeof log>[], calls: [] as string[] };
  const client = {
    getChainId: async () => 46630,
    getBlockNumber: async () => (st.calls.push("head"), st.head),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => (st.calls.push(`block ${blockNumber}`), { timestamp: 1_800_000_000n + blockNumber }),
    getLogs: async (p: { address: Address | Address[]; fromBlock: bigint; toBlock?: bigint }) => {
      const to = p.toBlock ?? st.head;
      if (to - p.fromBlock + 1n > 100_000n) throw new Error("query spans too many blocks");
      st.calls.push(`logs ${p.fromBlock}-${p.toBlock ?? "latest"}`);
      const want = (Array.isArray(p.address) ? p.address : [p.address]).map((a) => a.toLowerCase());
      return st.logs.filter((l) => l.blockNumber >= p.fromBlock && l.blockNumber <= to && want.includes(l.address.toLowerCase()));
    },
  };
  return { st, client };
}

describe("log index", () => {
  test("a wallet's history comes from the index, the blocks after it from one call to latest", async () => {
    const { st, client } = chain(250_000n);
    st.logs.push(opened(10n, 1n, ALICE), opened(20n, 2n, BOB), opened(150_000n, 3n, ALICE), queued(160_000n, 3n, ALICE), closed(200_000n, 1n));
    const kv = new MemoryKV();
    const idx = new LogIndex(kv, client as never, 46630, [ENGINE, POOL, undefined], 1n);
    expect(await idx.sync()).toBe(5);
    expect(await kv.get(LK.last)).toBe("250000");
    expect(st.calls.filter((c) => c.startsWith("logs"))).toEqual(["logs 1-100000", "logs 100001-200000", "logs 200001-250000"]);

    const mine = (await idx.read({ address: ENGINE, event: OPENED, args: { owner: ALICE } }))!;
    expect(mine.logs.map((l) => l.args.posId)).toEqual([1n, 3n]);
    expect(mine.logs[0]!.time).toBe(1_800_000_010);
    const ends = (await idx.read({ address: ENGINE, events: [CLOSED, QUEUED], args: { posId: [1n, 3n] } }))!;
    expect(ends.logs.map((l) => `${l.eventName} ${l.args.posId}`)).toEqual(["CloseQueued 3", "Closed 1"]);
    // no indexed argument, or a contract it doesn't follow: the index can't answer
    expect(await idx.read({ address: ENGINE, event: OPENED, args: {} })).toBeNull();
    expect(await idx.read({ address: "0x00000000000000000000000000000000000000ff", event: OPENED, args: { owner: ALICE } })).toBeNull();

    // a new open after the index: the desk reads it with one getLogs to latest, no head call
    st.head = 250_010n;
    st.logs.push(opened(250_005n, 4n, ALICE));
    st.calls.length = 0;
    const desk = new DeskReader({ client, kv, fromBlock: 1n, logIndex: idx } as unknown as DeskDeps);
    const logs = (await (desk as unknown as { logs: (p: object) => Promise<{ args: { posId: bigint } }[]> }).logs({ address: ENGINE, event: OPENED, args: { owner: ALICE }, fromBlock: 1n }));
    expect(logs.map((l) => l.args.posId)).toEqual([1n, 3n, 4n]);
    expect(st.calls).toEqual(["logs 250001-latest"]);
  });

  test("another deployment's index is cleared and built again; until then the desk scans", async () => {
    const { st, client } = chain(1_000n);
    st.logs.push(opened(10n, 1n, ALICE));
    const kv = new MemoryKV();
    await new LogIndex(kv, client as never, 46630, [ENGINE], 1n).sync();
    const other = new LogIndex(kv, client as never, 46630, [ENGINE], 5n);
    expect(await other.read({ address: ENGINE, event: OPENED, args: { owner: ALICE } })).toBeNull();
    const desk = new DeskReader({ client, kv, fromBlock: 5n, logIndex: other } as unknown as DeskDeps);
    st.calls.length = 0;
    await (desk as unknown as { logs: (p: object) => Promise<unknown[]> }).logs({ address: ENGINE, event: OPENED, args: { owner: ALICE }, fromBlock: 5n });
    expect(st.calls).toEqual(["head", "logs 5-latest"]);
    await other.sync();
    expect((await kv.keys(`${LK.prefix}t:`)).length).toBe(3);
    expect((await other.read({ address: ENGINE, event: OPENED, args: { owner: ALICE } }))!.logs.map((l) => l.args.posId)).toEqual([1n]);
  });
});
