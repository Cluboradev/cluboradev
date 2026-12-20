import { describe, expect, test } from "bun:test";
import { DeskReader, type DeskDeps } from "../src/api/desk.ts";

describe("desk log reads", () => {
  test("logs over a long range go out in windows the RPC accepts (100,000 blocks), the last to latest", async () => {
    const calls: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => 1_000n + 250_000n,
      getLogs: async (p: { fromBlock: bigint; toBlock?: bigint }) => {
        if (p.toBlock === undefined) {
          calls.push([p.fromBlock, -1n]);
          return [{ blockNumber: p.fromBlock }];
        }
        if (p.toBlock - p.fromBlock + 1n > 100_000n) throw new Error("query spans too many blocks");
        calls.push([p.fromBlock, p.toBlock]);
        return [{ blockNumber: p.fromBlock }];
      },
    };
    const desk = new DeskReader({ client, fromBlock: 1_000n } as unknown as DeskDeps);
    const logs = await (desk as unknown as { logs: (p: object) => Promise<unknown[]> }).logs({ address: "0x0" });
    expect(calls).toEqual([[1_000n, 100_999n], [101_000n, 200_999n], [201_000n, -1n]]); // the last window: to "latest"
    expect(calls.length).toBe(3);
    expect(logs).toHaveLength(3);
  });
});
