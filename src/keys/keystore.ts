import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scryptSync, pbkdf2Sync, createDecipheriv, createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { keccak256, toHex, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/**
 * Signing keys for the services and scripts (N-083). Keys live in Foundry keystores
 * (~/.foundry/keystores/<name>, created with `cast wallet new`); the password is typed at a hidden
 * prompt when a process starts and is never stored. A raw key in `.env` (<NAME>_KEY) still works
 * as a fallback for local development.
 */
export const KEYSTORE_DIR = join(homedir(), ".foundry", "keystores");

export function decryptKeystore(json: string, password: string): Hex {
  const k = JSON.parse(json);
  const c = k.crypto ?? k.Crypto;
  const kp = c.kdfparams;
  const salt = Buffer.from(kp.salt, "hex");
  const pw = Buffer.from(password.normalize("NFKD"), "utf8");
  let dk: Buffer;
  if (c.kdf === "scrypt") dk = scryptSync(pw, salt, kp.dklen, { N: kp.n, r: kp.r, p: kp.p, maxmem: 256 * kp.n * kp.r + 1024 * 1024 });
  else if (c.kdf === "pbkdf2") dk = pbkdf2Sync(pw, salt, kp.c, kp.dklen, "sha256");
  else throw new Error(`unsupported keystore kdf ${c.kdf}`);
  const ct = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(new Uint8Array(Buffer.concat([dk.subarray(16, 32), ct])));
  if (mac.slice(2) !== String(c.mac).toLowerCase()) throw new Error("wrong keystore password");
  if (c.cipher !== "aes-128-ctr") throw new Error(`unsupported keystore cipher ${c.cipher}`);
  const d = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  return toHex(new Uint8Array(Buffer.concat([d.update(ct), d.final()])));
}

/**
 * Web3 Secret Storage v3 keystore (scrypt, aes-128-ctr), the format Foundry reads. Used by the
 * signer B service to make its own key on its own machine (N-093), so that key never exists
 * anywhere else.
 */
export function encryptKeystore(privateKey: Hex, password: string, address: string, n = 131_072): string {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const r = 8;
  const p = 1;
  const pw = Buffer.from(password.normalize("NFKD"), "utf8");
  const dk = scryptSync(pw, salt, 32, { N: n, r, p, maxmem: 256 * n * r + 1024 * 1024 });
  const c = createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  const ct = Buffer.concat([c.update(Buffer.from(privateKey.slice(2), "hex")), c.final()]);
  const mac = keccak256(new Uint8Array(Buffer.concat([dk.subarray(16, 32), ct]))).slice(2);
  return JSON.stringify({
    version: 3,
    id: randomUUID(),
    address: address.toLowerCase().replace(/^0x/, ""),
    crypto: { cipher: "aes-128-ctr", cipherparams: { iv: iv.toString("hex") }, ciphertext: ct.toString("hex"), kdf: "scrypt", kdfparams: { dklen: 32, n, r, p, salt: salt.toString("hex") }, mac },
  });
}

/** Hidden prompt on the terminal (characters are not echoed). */
export async function readHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const stdin = process.stdin;
  stdin.setRawMode?.(true);
  stdin.resume();
  let buf = "";
  return new Promise((resolve) => {
    const onData = (d: Buffer) => {
      for (const ch of d.toString()) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(buf);
        }
        if (ch === "\u0003") process.exit(130);
        buf = ch === "\u007f" ? buf.slice(0, -1) : buf + ch;
      }
    };
    stdin.on("data", onData);
  });
}

/**
 * The account for a role, e.g. role "ORACLE_SIGNER_A":
 *   ORACLE_SIGNER_A_KEYSTORE=<keystore name>  → decrypt (password at a hidden prompt), or
 *   ORACLE_SIGNER_A_KEY=<0x…>                 → raw key from .env, or nothing.
 */
export async function accountFor(role: string, env: Record<string, string | undefined> = process.env, ask = readHidden): Promise<LocalAccount | undefined> {
  const name = env[`${role}_KEYSTORE`];
  if (name) {
    const path = name.includes("/") ? name : join(KEYSTORE_DIR, name);
    if (!existsSync(path)) throw new Error(`keystore not found for ${role}: ${path}`);
    const pk = decryptKeystore(readFileSync(path, "utf8"), await ask(`password for ${name} (hidden): `));
    return privateKeyToAccount(pk);
  }
  const raw = env[`${role}_KEY`];
  return raw ? privateKeyToAccount(raw as Hex) : undefined;
}
