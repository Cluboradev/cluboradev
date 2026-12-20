import { describe, expect, test } from "bun:test";
import { refuse, allowedContracts, HELPER } from "../scripts/wallet-helper.ts";
import { monthKey } from "../scripts/tester-setup.ts";
import { readFileSync } from "node:fs";
import { hexToString } from "viem";

// N-117: the local signing helper signs on 46630 only, for Clubora contracts only, for the local app only
const allowed = allowedContracts(readFileSync(new URL("../contracts/deployments/46630.json", import.meta.url), "utf8"));
const engine = [...allowed][1]!;
const ok = { method: "POST", origin: "http://127.0.0.1:4186", header: "1" };
const body = { chainId: 46630, to: engine, data: "0x12345678" };

describe("wallet helper refusals (N-117)", () => {
  test("allows the local app's transaction to a deployed contract on 46630", () => {
    expect(allowed.size).toBe(7);
    expect(refuse(ok, body, allowed)).toBeNull();
    expect(refuse({ method: "GET", origin: "http://localhost:4186", header: null }, null, allowed)).toBeNull();
  });
  test("refuses Elysium mainnet 99901 and any other chain", () => {
    expect(refuse(ok, { ...body, chainId: 99901 }, allowed)).toContain("99901");
    expect(refuse(ok, { ...body, chainId: 1 }, allowed)).toContain("refused: chain 1");
  });
  test("refuses other origins, a missing header, other contracts, ETH and bad input", () => {
    expect(refuse({ ...ok, origin: "https://evil.example" }, body, allowed)).toBe("origin not allowed");
    expect(refuse({ ...ok, origin: null }, body, allowed)).toBe("origin not allowed");
    expect(refuse({ ...ok, header: null }, body, allowed)).toBe("missing helper header");
    expect(refuse(ok, { ...body, to: "0x" + "11".repeat(20) }, allowed)).toContain("not a Clubora contract");
    expect(refuse(ok, { ...body, value: "1" }, allowed)).toContain("no ETH");
    expect(refuse(ok, { ...body, data: "0x12" }, allowed)).toBe("bad calldata");
    expect(refuse(ok, { ...body, gas: "1e9" }, allowed)).toBe("bad gas");
  });
  test("listens on 127.0.0.1 only and the record must be the 46630 one", () => {
    expect(HELPER.host).toBe("127.0.0.1");
    expect(() => allowedContracts(JSON.stringify({ chainId: 99901, contracts: {} }))).toThrow();
  });
  test("the promotion round's month key", () => {
    expect(hexToString(monthKey(new Date("2026-12-12T00:00:00Z")), { size: 32 }).replace(/\0+$/, "")).toBe("2026-12");
  });
});
