import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, encryptKeystore, readHidden } from "../keys/keystore.ts";
import { clubOracleAbi } from "../chain/abi.ts";
import { digestFor, type SignRequest } from "./digests.ts";
import { AuthCheck } from "./signer.ts";
import { SignerPolicy, type ChainView } from "./policy.ts";

/**
 * Oracle signer B as its own small service (N-093), run on a separate machine from the worker.
 *
 *   bun signer-b.js new <keystore.json>   make signer B's key here (password twice, hidden);
 *                                         writes the keystore (mode 600) and <keystore>.addr
 *   bun signer-b.js serve                 password at a hidden prompt, then serve on 127.0.0.1
 *
 * serve reads (env): SIGNER_B_KEYSTORE, SIGNER_B_SECRET_FILE, SIGNER_B_CHAIN_ID, SIGNER_B_ORACLE,
 * SIGNER_B_RPC_URL (read-only, for its own checks), SIGNER_B_PORT (default 8788). It listens on
 * 127.0.0.1 only; the worker reaches it through an SSH tunnel. Every request must carry the HMAC of
 * the shared secret (src/signer/signer.ts). Every signature is logged.
 */
export function startSignerService(o: {
  account: { address: Address; signMessage: (a: { message: { raw: Hex } }) => Promise<Hex> };
  secret: string;
  chainId: number;
  oracle: Address;
  chain: ChainView;
  /** ClubOracle.MIN_POST_INTERVAL of this deployment (N-105); default the mainnet 600 */
  minPostIntervalS?: number;
  port?: number;
  hostname?: string;
  log?: (line: string) => void;
}) {
  const auth = new AuthCheck(o.secret);
  const policy = new SignerPolicy({ chainId: o.chainId, oracle: o.oracle, minPostIntervalS: o.minPostIntervalS }, o.chain);
  const log = o.log ?? ((l: string) => console.log(`${new Date().toISOString()} ${l}`));
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return Bun.serve({
    port: o.port ?? 8788,
    hostname: o.hostname ?? "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST") return json(405, { error: "POST only" });
      const body = await req.text();
      if (body.length > 4_096) return json(413, { error: "too large" });
      if (!auth.ok(req.headers.get("x-clubora-ts"), req.headers.get("x-clubora-auth"), body)) {
        log("refused: bad or replayed authentication");
        return json(401, { error: "unauthorized" });
      }
      if (url.pathname === "/v1/info") return json(200, { address: o.account.address, chainId: o.chainId, oracle: o.oracle });
      if (url.pathname !== "/v1/sign") return json(404, { error: "not found" });
      let msg: { chainId?: unknown; oracle?: unknown; request?: SignRequest };
      try {
        msg = JSON.parse(body);
      } catch {
        return json(400, { error: "bad json" });
      }
      const r = msg.request as SignRequest;
      let why: string | null;
      try {
        why = await policy.check(msg.chainId, msg.oracle, r);
      } catch (e) {
        log(`refused: chain read failed (${(e as Error).message.split("\n")[0]})`);
        return json(503, { error: "chain read failed" });
      }
      const what = r ? `${r.kind} ${r.clubId} ${JSON.stringify({ ...r, kind: undefined, clubId: undefined })}` : "?";
      if (why) {
        log(`refused ${what}: ${why}`);
        return json(403, { error: why });
      }
      const signature = await o.account.signMessage({ message: { raw: digestFor(o.chainId, o.oracle, r) } });
      log(`signed ${what}`);
      return json(200, { signature });
    },
  });
}

export function viemChainView(rpcUrl: string, oracle: Address): ChainView {
  const c = createPublicClient({ transport: http(rpcUrl) });
  return {
    async price(clubId) {
      const [px, updatedAt] = (await c.readContract({ address: oracle, abi: clubOracleAbi, functionName: "priceOf", args: [clubId] })) as readonly [bigint, bigint, boolean];
      const resultId = (await c.readContract({ address: oracle, abi: clubOracleAbi, functionName: "lastResultId", args: [clubId] })) as bigint;
      const holdNonce = (await c.readContract({ address: oracle, abi: clubOracleAbi, functionName: "holdNonce", args: [clubId] })) as bigint;
      return { px, updatedAt: BigInt(updatedAt), resultId: BigInt(resultId), holdNonce: BigInt(holdNonce) };
    },
    async lock(clubId) {
      const l = (await c.readContract({ address: oracle, abi: clubOracleAbi, functionName: "lockOf", args: [clubId] })) as readonly [bigint, bigint, bigint, bigint];
      return { start: BigInt(l[0]), end: BigInt(l[1]), nonce: BigInt(l[2]) };
    },
  };
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "new") {
    if (!arg) throw new Error("usage: new <keystore.json>");
    if (existsSync(arg)) throw new Error(`${arg} exists; not overwritten`);
    const pw = await readHidden("new password for signer B (hidden): ");
    if (pw.length < 12) throw new Error("use at least 12 characters");
    if ((await readHidden("again (hidden): ")) !== pw) throw new Error("passwords differ");
    const pk = generatePrivateKey();
    const address = privateKeyToAccount(pk).address;
    writeFileSync(arg, encryptKeystore(pk, pw, address), { mode: 0o600 });
    chmodSync(arg, 0o600);
    writeFileSync(`${arg}.addr`, `${address}\n`);
    console.log(`signer B address: ${address}`);
    return;
  }
  if (cmd === "serve") {
    const need = (k: string) => {
      const v = process.env[k];
      if (!v) throw new Error(`${k} not set`);
      return v;
    };
    const secret = readFileSync(need("SIGNER_B_SECRET_FILE"), "utf8").trim();
    if (!/^[0-9a-f]{64,}$/i.test(secret)) throw new Error("the secret file must hold at least 32 random bytes as hex");
    const oracle = need("SIGNER_B_ORACLE") as Address;
    const chainId = Number(need("SIGNER_B_CHAIN_ID"));
    if (chainId === 99901 && process.env.CONFIRM_MAINNET !== "99901") throw new Error("mainnet needs CONFIRM_MAINNET=99901");
    const ksPath = need("SIGNER_B_KEYSTORE");
    const account = privateKeyToAccount(decryptKeystore(readFileSync(ksPath, "utf8"), await readHidden(`password for ${ksPath} (hidden): `)));
    const chain = viemChainView(need("SIGNER_B_RPC_URL"), oracle);
    const port = Number(process.env.SIGNER_B_PORT ?? 8788);
    const rpcClient = createPublicClient({ transport: http(need("SIGNER_B_RPC_URL")) });
    const actual = await rpcClient.getChainId();
    if (actual !== chainId) throw new Error(`RPC serves chain ${actual}, not ${chainId}`);
    const minPostIntervalS = Number(await rpcClient.readContract({ address: oracle, abi: clubOracleAbi, functionName: "MIN_POST_INTERVAL" }));
    if (chainId === 99901 && minPostIntervalS !== 600) throw new Error(`mainnet ClubOracle interval is ${minPostIntervalS} s, not 600`);
    startSignerService({ account, secret, chainId, oracle, chain, port, minPostIntervalS });
    console.log(`signer B ${account.address} serving on 127.0.0.1:${port} (chain ${chainId}, oracle ${oracle}, post interval ${minPostIntervalS} s)`);
    return;
  }
  console.log("usage: signer-b new <keystore.json> | serve");
}

if (import.meta.main) await main();
