import { expect, test } from "bun:test";
import { createdContracts } from "../scripts/verify-sourcify.ts";

test("every created contract once, calls and duplicates left out", () => {
  const run = { transactions: [
    { transactionType: "CREATE", contractName: "ClubOracle", contractAddress: "0xAa00000000000000000000000000000000000001" },
    { transactionType: "CALL", contractName: "ClubOracle", contractAddress: "0xAa00000000000000000000000000000000000001" },
    { transactionType: "CREATE2", contractName: "ERC1967Proxy", contractAddress: "0xaa00000000000000000000000000000000000002" },
  ] };
  const again = { transactions: [{ transactionType: "CREATE", contractName: "ClubOracle", contractAddress: "0xaa00000000000000000000000000000000000001" }] };
  expect(createdContracts([run, again])).toEqual([
    { name: "ClubOracle", address: "0xAa00000000000000000000000000000000000001" },
    { name: "ERC1967Proxy", address: "0xaa00000000000000000000000000000000000002" },
  ]);
});
