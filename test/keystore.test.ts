import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { decryptKeystore, accountFor } from "../src/keys/keystore.ts";

/** Keystores made by `cast wallet new` decrypt to the address cast printed (throwaway test password). */
const haveCast = !!Bun.which("cast");

describe.skipIf(!haveCast)("Foundry keystores (N-083)", () => {
  test("decrypts a cast keystore; wrong password refused; accountFor reads it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clubora-ks-"));
    try {
      const p = Bun.spawnSync(["cast", "wallet", "new", dir, "test-wallet", "--unsafe-password", "test-only-password"]);
      const printed = /0x[0-9a-fA-F]{40}/.exec(p.stdout.toString())![0];
      const file = join(dir, readdirSync(dir)[0]!);
      const pk = decryptKeystore(readFileSync(file, "utf8"), "test-only-password");
      expect(privateKeyToAccount(pk).address.toLowerCase()).toBe(printed.toLowerCase());
      expect(() => decryptKeystore(readFileSync(file, "utf8"), "wrong")).toThrow(/wrong keystore password/);
      const acct = await accountFor("ORACLE_SIGNER_A", { ORACLE_SIGNER_A_KEYSTORE: file }, async () => "test-only-password");
      expect(acct!.address.toLowerCase()).toBe(printed.toLowerCase());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("falls back to a raw key in .env, or nothing", async () => {
    const k = generatePrivateKey();
    expect((await accountFor("LIQUIDATOR", { LIQUIDATOR_KEY: k }))!.address).toBe(privateKeyToAccount(k).address);
    expect(await accountFor("LIQUIDATOR", {})).toBeUndefined();
  });
});

describe("env writer", () => {
  test("updates or appends variables, leaves other lines alone", async () => {
    const { upsertEnv } = await import("../scripts/wallets-env.ts");
    expect(upsertEnv("A=1\nTOKEN=keep\n", { A: "2", B: "3", C: undefined })).toBe("A=2\nTOKEN=keep\nB=3\n");
    expect(upsertEnv("", { X: "0x1" })).toBe("X=0x1\n");
  });
});
