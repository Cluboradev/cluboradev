#!/usr/bin/env bun
/**
 * Moves one existing keystore onto the machine it runs on (docs/HOSTING.md, "Moving the testnet
 * worker"): reads the encrypted file copied from the old machine, opens it with its password at a
 * hidden prompt, and writes it again in ~/.foundry/keystores/<name> under a new password (or the same
 * one: press Enter at the new-password prompt). The address stays the same, which matters where a
 * contract fixed it at deployment (ClubOracle's signer A, LiquidityPool's window keeper). Prints only
 * the address; refuses to overwrite, and refuses when --expect names another address. Deletes the
 * copied file once the new keystore is written and checked.
 *
 *   bun scripts/keystore-rekey.ts <copied file> clubora-<role> [--expect 0x…]
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { KEYSTORE_DIR, encryptKeystore, decryptKeystore, readHidden } from "../src/keys/keystore.ts";
import { ALLOWED } from "./keystore-new.ts";

const stop = (m: string): never => {
  console.error(`STOP: ${m}. Nothing was changed.`);
  process.exit(1);
};

if (import.meta.main) {
  const [src = "", name = "", ...rest] = process.argv.slice(2);
  const expect = rest[rest.indexOf("--expect") + 1];
  if (!src || !ALLOWED.test(name)) {
    console.error("usage: bun scripts/keystore-rekey.ts <copied file> clubora-<role> [--expect 0x…]");
    process.exit(2);
  }
  if (!existsSync(src)) stop(`no file ${src}`);
  const path = join(KEYSTORE_DIR, name);
  if (existsSync(path)) stop(`${path} already exists`);
  const old = readFileSync(src, "utf8");
  let pk: `0x${string}` | undefined;
  for (let i = 0; i < 3 && !pk; i++) {
    try {
      pk = decryptKeystore(old, await readHidden(`password of ${name} on the old machine (hidden): `));
    } catch {
      console.error("that password does not open it");
    }
  }
  if (!pk) stop(`${name} was not opened`);
  const address = privateKeyToAccount(pk!).address;
  if (rest.includes("--expect") && (!expect || expect.toLowerCase() !== address.toLowerCase())) stop(`${name} is ${address}, not the expected ${expect}`);
  let pw = await readHidden(`new password for ${name} on this machine (hidden; Enter keeps the same): `);
  if (pw !== "") {
    if (pw.length < 12) stop("use at least 12 characters");
    if ((await readHidden("the same password again (hidden): ")) !== pw) stop("the two passwords differ");
  }
  const json = pw === "" ? old : encryptKeystore(pk!, pw, address);
  if (pw !== "" && decryptKeystore(json, pw) !== pk) throw new Error("keystore check failed");
  mkdirSync(KEYSTORE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(path, json, { mode: 0o600, flag: "wx" });
  rmSync(src);
  console.log(`${name}: ${address}`);
}
