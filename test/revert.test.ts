import { describe, expect, test } from "bun:test";
import { encodeErrorResult, encodeFunctionData, parseAbi } from "viem";
import { clubOracleAbi, erc20Abi } from "../src/chain/abi.ts";
import { revertName } from "../src/chain/revert.ts";
import { TxSender } from "../src/chain/sender.ts";
import { privateKeyToAccount } from "viem/accounts";
import { devKey } from "./helpers/dev-keys.ts";

/** reverts by name in the e2e and the worker (N-109): "BadLock()", not "unknown reason" */
describe("revert names", () => {
  const badLock = encodeErrorResult({ abi: clubOracleAbi, errorName: "BadLock" });
  test("raw revert data anywhere in an RPC error chain is decoded against the ABI", () => {
    const rpcErr = Object.assign(new Error("Execution reverted for an unknown reason."), { cause: Object.assign(new Error("execution reverted"), { data: badLock }) });
    expect(revertName(rpcErr, clubOracleAbi)).toBe("BadLock()");
    expect(revertName(Object.assign(new Error("x"), { details: `execution reverted: ${badLock}` }), clubOracleAbi)).toBe("BadLock()");
    const reason = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["gap"] });
    expect(revertName(Object.assign(new Error("x"), { data: reason }))).toBe("Error: gap");
    expect(revertName(new Error("fetch failed"))).toBeUndefined();
  });
  test("anvil's \"custom error 0x<selector>: <args>\" is decoded with its arguments", () => {
    const full = encodeErrorResult({ abi: erc20Abi, errorName: "ERC20InsufficientBalance", args: ["0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", 0n, 5_000_000n] });
    const details = `execution reverted: custom error ${full.slice(0, 10)}: ${full.slice(10)}`;
    expect(revertName(Object.assign(new Error("x"), { details }), erc20Abi)).toBe("ERC20InsufficientBalance(0x14dC79964da2C08b23698B3D3cc7Ca32193d9955, 0, 5000000)");
  });
  test("a send that would revert says so by name, and nothing is sent", async () => {
    let sent = 0;
    const pc = {
      estimateGas: async () => {
        throw Object.assign(new Error("Execution reverted for an unknown reason."), { cause: { data: badLock } });
      },
      estimateFeesPerGas: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
      getTransactionCount: async () => 0,
      sendRawTransaction: async () => (sent++, "0x" as never),
      getTransaction: async () => null,
    };
    const s = new TxSender(pc as never, privateKeyToAccount(devKey(7)), 46630);
    const data = encodeFunctionData({ abi: clubOracleAbi, functionName: "setLock", args: [`0x${"11".repeat(32)}`, 1n, 2n, 3n, "0x", "0x"] });
    await expect(s.send({ to: "0x0000000000000000000000000000000000000001", data, abi: clubOracleAbi })).rejects.toThrow("reverts BadLock() (at gas estimation, nothing sent)");
    expect(sent).toBe(0);
  });
});
