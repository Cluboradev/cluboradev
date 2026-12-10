import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http, parseEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { fundSplit } from "../scripts/fund-split.ts";
import { devKey } from "./helpers/dev-keys.ts";

/** Local anvil chains only; throwaway addresses; anvil's public dev key as the deployer. */
const DEV = devKey(0);
const have = !!Bun.which("anvil");
const procs: ReturnType<typeof Bun.spawn>[] = [];
const start = async (chainId: number, port: number) => {
  procs.push(Bun.spawn(["anvil", "--chain-id", String(chainId), "--port", String(port), "--silent"], { stdout: "ignore", stderr: "ignore" }));
  const c = createPublicClient({ transport: http(`http://127.0.0.1:${port}`) });
  for (let i = 0; i < 50; i++) {
    try {
      await c.getBlockNumber();
      return c;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error("anvil did not start");
};

describe.skipIf(!have)("fund-split", () => {
  const dir = mkdtempSync(join(tmpdir(), "clubora-wallets-"));
  const names = ["clubora-pusher", "clubora-window-keeper", "clubora-liquidator", "clubora-timelock-proposer"];
  const addrs = Object.fromEntries(names.map((n) => [n, privateKeyToAccount(generatePrivateKey()).address]));
  let elysium: Awaited<ReturnType<typeof start>>;
  let orbit: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    writeFileSync(join(dir, "clubora-deployer.addr"), privateKeyToAccount(DEV).address);
    for (const n of names) writeFileSync(join(dir, `${n}.addr`), addrs[n]!);
    elysium = await start(99801, 18_561);
    await start(31337, 18_562);
    orbit = await start(46630, 18_563);
  });
  afterAll(() => {
    procs.forEach((p) => p.kill());
    rmSync(dir, { recursive: true, force: true });
  });
  const logs: string[] = [];
  const deps = (port: number) => ({ rpcUrl: `http://127.0.0.1:${port}`, walletsDir: dir, deployer: async () => privateKeyToAccount(DEV), log: (s: string) => void logs.push(s) });

  test("refuses any chain other than 99801 and sends nothing", async () => {
    expect(await fundSplit(deps(18_562))).toBe(false);
    expect(logs.at(-1)).toContain("is not testnet 99801");
    expect(await fundSplit({ ...deps(18_562), chainId: 31337 })).toBe(false);
    expect(logs.at(-1)).toContain("not allowed");
    expect(await fundSplit({ ...deps(18_561), chainId: 46630 })).toBe(false); // RPC serves 99801
    expect(logs.at(-1)).toContain("is not testnet 46630");
  });

  test("test-only 46630: splits 0.01 / 0.005 / 0.002 / 0.001 ETH, keeps 0.005, PASS", async () => {
    expect(await fundSplit({ ...deps(18_563), chainId: 46630 })).toBe(true);
    expect(logs.at(-1)).toBe("PASS");
    expect(logs.some((l) => l.includes(" ETH"))).toBe(true);
    const want = { "clubora-pusher": "0.01", "clubora-window-keeper": "0.005", "clubora-liquidator": "0.002", "clubora-timelock-proposer": "0.001" } as Record<string, string>;
    for (const n of names) expect(await orbit.getBalance({ address: addrs[n]! })).toBe(parseEther(want[n]!));
  }, 60_000);

  test("splits 0.1 / 0.05 / 0.02 / 0.01, prints before and after, PASS; a re-run sends nothing", async () => {
    expect(await fundSplit(deps(18_561))).toBe(true);
    expect(logs).toContain("balances before:");
    expect(logs).toContain("balances after:");
    expect(logs.at(-1)).toBe("PASS");
    const want = { "clubora-pusher": "0.1", "clubora-window-keeper": "0.05", "clubora-liquidator": "0.02", "clubora-timelock-proposer": "0.01" } as Record<string, string>;
    for (const n of names) expect(await elysium.getBalance({ address: addrs[n]! })).toBe(parseEther(want[n]!));
    const n = logs.length;
    expect(await fundSplit(deps(18_561))).toBe(true);
    expect(logs.slice(n).some((l) => l.includes("nothing sent"))).toBe(true);
    for (const k of names) expect(await elysium.getBalance({ address: addrs[k]! })).toBe(parseEther(want[k]!));
  }, 60_000);

  test("refuses when the deployer cannot keep 0.05, and when the keystore is another address", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "clubora-wallets-"));
    const poor = privateKeyToAccount(generatePrivateKey());
    writeFileSync(join(fresh, "clubora-deployer.addr"), poor.address);
    for (const n of names) writeFileSync(join(fresh, `${n}.addr`), privateKeyToAccount(generatePrivateKey()).address);
    await elysium.request({ method: "anvil_setBalance" as never, params: [poor.address, "0x" + parseEther("0.2").toString(16)] as never });
    expect(await fundSplit({ ...deps(18_561), walletsDir: fresh, deployer: async () => poor })).toBe(false);
    expect(logs.at(-1)).toContain("nothing sent");
    await elysium.request({ method: "anvil_setBalance" as never, params: [poor.address, "0x" + parseEther("1").toString(16)] as never });
    expect(await fundSplit({ ...deps(18_561), walletsDir: fresh, deployer: async () => privateKeyToAccount(DEV) })).toBe(false);
    expect(logs.at(-1)).toContain("is not clubora-deployer");
    rmSync(fresh, { recursive: true, force: true });
  }, 60_000);
});
