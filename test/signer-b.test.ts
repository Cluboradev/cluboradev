import { describe, expect, test } from "bun:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverMessageAddress, type Hex } from "viem";
import { encryptKeystore, decryptKeystore } from "../src/keys/keystore.ts";
import { AuthCheck, authHeaders, RemoteOracleSigner, LocalOracleSigner } from "../src/signer/signer.ts";
import { SignerPolicy, type ChainView } from "../src/signer/policy.ts";
import { startSignerService } from "../src/signer/service.ts";
import { postDigestRaw, lockDigestRaw } from "../src/signer/digests.ts";

const ORACLE = "0x00000000000000000000000000000000000000aa" as const;
const CLUB = `0x${"11".repeat(32)}` as Hex;
const SECRET = "ab".repeat(32);

function chain(over: Partial<{ px: bigint; updatedAt: bigint; resultId: bigint; holdNonce: bigint; lockNonce: bigint; lockStart: bigint; lockEnd: bigint }> = {}): ChainView {
  const s = { px: 100_00000000n, updatedAt: 0n, resultId: 5n, holdNonce: 0n, lockNonce: 0n, lockStart: 0n, lockEnd: 0n, ...over };
  return { price: async () => s, lock: async () => ({ start: s.lockStart, end: s.lockEnd, nonce: s.lockNonce }) };
}

describe("signer B keystore (N-093)", () => {
  test("a keystore it writes decrypts back to the same key; a wrong password is refused", () => {
    const pk = generatePrivateKey();
    const a = privateKeyToAccount(pk);
    const ks = encryptKeystore(pk, "correct horse battery", a.address, 1024);
    expect(JSON.parse(ks).address).toBe(a.address.toLowerCase().slice(2));
    expect(decryptKeystore(ks, "correct horse battery")).toBe(pk);
    expect(() => decryptKeystore(ks, "wrong")).toThrow("wrong keystore password");
  });
});

describe("signer B authentication", () => {
  test("right secret within 30 s passes once; replay, wrong secret, old or altered body fail", () => {
    const a = new AuthCheck(SECRET);
    const now = 1_800_000_000_000;
    const h = authHeaders(SECRET, "{}", now);
    expect(a.ok(h["x-clubora-ts"]!, h["x-clubora-auth"]!, "{}", now)).toBe(true);
    expect(a.ok(h["x-clubora-ts"]!, h["x-clubora-auth"]!, "{}", now)).toBe(false); // replay
    const bad = authHeaders("cd".repeat(32), "{}", now);
    expect(a.ok(bad["x-clubora-ts"]!, bad["x-clubora-auth"]!, "{}", now)).toBe(false);
    const old = authHeaders(SECRET, "{}", now - 31_000);
    expect(a.ok(old["x-clubora-ts"]!, old["x-clubora-auth"]!, "{}", now)).toBe(false);
    const h2 = authHeaders(SECRET, '{"a":1}', now);
    expect(a.ok(h2["x-clubora-ts"]!, h2["x-clubora-auth"]!, '{"a":2}', now)).toBe(false);
    expect(a.ok(null, null, "{}", now)).toBe(false);
  });
});

describe("signer B policy: checked against the chain itself", () => {
  const now = 1_800_000_000_000;
  const nowS = BigInt(now / 1000);
  const post = (px: string, rid = "6") => ({ kind: "post" as const, clubId: CLUB, px1e8: px, resultId: rid });
  test("wrong chain or oracle, bad club id", async () => {
    const p = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain());
    expect(await p.check(1, ORACLE, post("100"), now)).toBe("wrong chain");
    expect(await p.check(46630, "0x00000000000000000000000000000000000000bb", post("100"), now)).toBe("wrong oracle");
    expect(await p.check(46630, ORACLE, { ...post("100"), clubId: "0x12" as Hex }, now)).toBe("bad club id");
  });
  test("post: 15% band, 10-minute interval, resultId above the chain's; first post free", async () => {
    const p = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ updatedAt: nowS - 700n }));
    expect(await p.check(46630, ORACLE, post("11500000000"), now)).toBeNull();
    expect(await p.check(46630, ORACLE, post("11500000001"), now)).toBe("move above 15%");
    expect(await p.check(46630, ORACLE, post("8499999999"), now)).toBe("move above 15%");
    expect(await p.check(46630, ORACLE, post("10000000000", "5"), now)).toBe("resultId not above the chain's");
    const soon = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ updatedAt: nowS - 500n }));
    expect(await soon.check(46630, ORACLE, post("10000000000"), now)).toBe("within the post interval of the last post");
    // a test-chain deployment at 30 s (N-105): 25 s after is refused, 30 s after is fine; post limit 22 per 10 min
    const fast = new SignerPolicy({ chainId: 46630, oracle: ORACLE, minPostIntervalS: 30 }, chain({ updatedAt: nowS - 20n }));
    expect(await fast.check(46630, ORACLE, post("10000000000"), now)).toBe("within the post interval of the last post");
    const fast2 = new SignerPolicy({ chainId: 46630, oracle: ORACLE, minPostIntervalS: 30 }, chain({ updatedAt: nowS - 30n }));
    for (let i = 0; i < 22; i++) expect(await fast2.check(46630, ORACLE, post("10000000000"), now)).toBeNull();
    expect(await fast2.check(46630, ORACLE, post("10000000000"), now)).toBe("rate limit (post for this club)");
    const first = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ px: 0n, updatedAt: nowS }));
    expect(await first.check(46630, ORACLE, post("99999999999999"), now)).toBeNull();
  });
  test("per-club rate limit: 3 posts per 10 minutes", async () => {
    const p = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ updatedAt: nowS - 700n }));
    for (let i = 0; i < 3; i++) expect(await p.check(46630, ORACLE, post("10000000000"), now)).toBeNull();
    expect(await p.check(46630, ORACLE, post("10000000000"), now)).toBe("rate limit (post for this club)");
    expect(await p.check(46630, ORACLE, post("10000000000"), now + 601_000)).toBeNull();
  });
  const D6 = 6n * 86400n;
  const lock = (start: bigint, end: bigint, nonce = "4") => ({ kind: "lock" as const, clubId: CLUB, start: String(start), end: String(end), nonce });
  test("new lock: nonce above the chain's, exactly the full 6 days, not backdated, at most 30 days ahead; release allowed", async () => {
    const p = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ lockNonce: 3n }));
    expect(await p.check(46630, ORACLE, lock(nowS, nowS + D6), now)).toBeNull();
    expect(await p.check(46630, ORACLE, lock(nowS + 3600n, nowS + 3600n + D6), now)).toBeNull(); // kickoff in an hour
    expect(await p.check(46630, ORACLE, lock(nowS, nowS + D6, "3"), now)).toBe("nonce not above the chain's");
    // I-6: a short lock is refused, so a compromised worker cannot get one that lapses before the result
    expect(await p.check(46630, ORACLE, lock(nowS, nowS + 4n * 3600n), now)).toBe("a new lock runs the full 6 days");
    expect(await p.check(46630, ORACLE, lock(nowS, nowS + D6 - 1n), now)).toBe("a new lock runs the full 6 days");
    expect(await p.check(46630, ORACLE, lock(nowS, nowS + D6 + 1n), now)).toBe("a new lock runs the full 6 days");
    // a start in the past would shorten it on chain (the contract moves start up to now)
    expect(await p.check(46630, ORACLE, lock(nowS - 60n, nowS - 60n + D6), now)).toBeNull(); // send delay
    expect(await p.check(46630, ORACLE, lock(nowS - 86400n, nowS - 86400n + D6), now)).toBe("lock start in the past");
    expect(await p.check(46630, ORACLE, lock(nowS + 31n * 86400n, nowS + 31n * 86400n + D6), now)).toBe("lock more than 30 days ahead");
    expect(await p.check(46630, ORACLE, lock(0n, 0n), now)).toBeNull();
  });
  test("a pending lock may be moved (rescheduled kickoff) only to another full 6-day lock", async () => {
    const p = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ lockNonce: 3n, lockStart: nowS + 7200n, lockEnd: nowS + 7200n + D6 }));
    expect(await p.check(46630, ORACLE, lock(nowS + 3600n, nowS + 3600n + D6), now)).toBeNull();
    expect(await p.check(46630, ORACLE, lock(nowS + 3600n, nowS + 7200n), now)).toBe("a new lock runs the full 6 days");
  });
  test("a lock in effect keeps its start and is never shortened; extending to the cap and releasing are signed", async () => {
    const start = nowS - 3600n;
    const p = new SignerPolicy({ chainId: 46630, oracle: ORACLE }, chain({ lockNonce: 3n, lockStart: start, lockEnd: start + 86400n }));
    expect(await p.check(46630, ORACLE, lock(start, start + 86400n - 1n), now)).toBe("a lock in effect is never shortened");
    expect(await p.check(46630, ORACLE, lock(start, nowS + 60n), now)).toBe("a lock in effect is never shortened");
    expect(await p.check(46630, ORACLE, lock(nowS, nowS + D6), now)).toBe("a lock in effect keeps its start");
    expect(await p.check(46630, ORACLE, lock(start, start + D6 + 1n), now)).toBe("lock longer than 6 days");
    expect(await p.check(46630, ORACLE, lock(start, start + 2n * 86400n), now)).toBeNull();
    expect(await p.check(46630, ORACLE, lock(start, start + D6), now)).toBeNull();
    expect(await p.check(46630, ORACLE, lock(0n, 0n), now)).toBeNull();
  });
});

describe("signer B service over HTTP", () => {
  test("signs what the policy allows with its own key, from its own digest; refuses the rest; rejects bad auth", async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const lines: string[] = [];
    const srv = startSignerService({ account: acct, secret: SECRET, chainId: 46630, oracle: ORACLE, chain: chain({ updatedAt: 0n }), port: 0, log: (l) => lines.push(l) });
    try {
      const url = `http://127.0.0.1:${srv.port}`;
      const info = await RemoteOracleSigner.info(url, SECRET);
      expect(info).toEqual({ address: acct.address, chainId: 46630, oracle: ORACLE });
      const b = new RemoteOracleSigner(acct.address, url, SECRET, 46630, ORACLE);
      const sig = await b.sign({ kind: "post", clubId: CLUB, px1e8: "11000000000", resultId: "9" });
      expect(await recoverMessageAddress({ message: { raw: postDigestRaw(46630, ORACLE, CLUB, 11000000000n, 9n) }, signature: sig })).toBe(acct.address);
      // the local signer A signs the same digest
      const a = new LocalOracleSigner(privateKeyToAccount(generatePrivateKey()), 46630, ORACLE);
      const sigL = await a.sign({ kind: "lock", clubId: CLUB, start: "0", end: "0", nonce: "1" });
      expect(await recoverMessageAddress({ message: { raw: lockDigestRaw(46630, ORACLE, CLUB, 0n, 0n, 1n) }, signature: sigL })).toBe(a.address);
      await expect(b.sign({ kind: "post", clubId: CLUB, px1e8: "20000000000", resultId: "10" })).rejects.toThrow("move above 15%");
      const wrong = new RemoteOracleSigner(acct.address, url, "cd".repeat(32), 46630, ORACLE);
      await expect(wrong.sign({ kind: "post", clubId: CLUB, px1e8: "11000000000", resultId: "11" })).rejects.toThrow("unauthorized");
      const other = new RemoteOracleSigner(acct.address, url, SECRET, 1, ORACLE);
      await expect(other.sign({ kind: "post", clubId: CLUB, px1e8: "11000000000", resultId: "11" })).rejects.toThrow("wrong chain");
      expect(lines.some((l) => l.startsWith("signed post"))).toBe(true);
      expect(lines.some((l) => l.startsWith("refused") && l.includes("move above 15%"))).toBe(true);
      expect(lines.join("\n")).not.toContain(SECRET);
    } finally {
      srv.stop(true);
    }
  });
});
