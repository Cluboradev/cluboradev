#!/usr/bin/env bun
/**
 * Makes one encrypted keystore on the machine it runs on (a server without Foundry), in Foundry's
 * format at ~/.foundry/keystores/<name> (docs/HOSTING.md, docs/DEPLOY.md "Mainnet wallets"). The key
 * is made here and never leaves; the password is typed twice at a hidden prompt and never stored.
 * Prints only the public address. Refuses to overwrite.
 *
 *   bun scripts/keystore-new.ts clubora-pusher
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { KEYSTORE_DIR, encryptKeystore, decryptKeystore, readHidden } from "../src/keys/keystore.ts";

export const ALLOWED = /^clubora-[a-z0-9-]{2,40}$/;

if (import.meta.main) {
  const name = process.argv[2] ?? "";
  if (!ALLOWED.test(name)) {
    console.error("usage: bun scripts/keystore-new.ts clubora-<role>   (for example clubora-pusher)");
    process.exit(2);
  }
  const path = join(KEYSTORE_DIR, name);
  if (existsSync(path)) {
    console.error(`STOP: ${path} already exists. Nothing was changed.`);
    process.exit(1);
  }
  const pw = await readHidden(`new password for ${name} (hidden): `);
  if (pw.length < 12) {
    console.error("STOP: use at least 12 characters. Nothing was changed.");
    process.exit(1);
  }
  if ((await readHidden("the same password again (hidden): ")) !== pw) {
    console.error("STOP: the two passwords differ. Nothing was changed.");
    process.exit(1);
  }
  const pk = generatePrivateKey();
  const address = privateKeyToAccount(pk).address;
  const json = encryptKeystore(pk, pw, address);
  if (decryptKeystore(json, pw) !== pk) throw new Error("keystore check failed");
  mkdirSync(KEYSTORE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(path, json, { mode: 0o600, flag: "wx" });
  console.log(`${name}: ${address}`);
}
