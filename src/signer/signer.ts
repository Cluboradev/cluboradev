import { createHmac, timingSafeEqual } from "node:crypto";
import type { Address, Hex, LocalAccount } from "viem";
import { digestFor, type SignRequest } from "./digests.ts";

/**
 * An oracle signer (N-093). Signer A is a local keystore in the worker. Signer B runs as its own
 * small service on another machine; the worker asks it for each signature over an SSH tunnel,
 * authenticated with a shared secret. Either way the signer computes the digest itself from the
 * request fields: it never signs a hash it was handed.
 */
export interface OracleSigner {
  readonly address: Address;
  readonly where: "local" | "remote";
  sign(r: SignRequest): Promise<Hex>;
}

export class LocalOracleSigner implements OracleSigner {
  readonly where = "local" as const;
  constructor(private account: LocalAccount, private chainId: number, private oracle: Address) {}
  get address() {
    return this.account.address;
  }
  sign(r: SignRequest): Promise<Hex> {
    return this.account.signMessage({ message: { raw: digestFor(this.chainId, this.oracle, r) } });
  }
}

/** HMAC-SHA256 over "<unix seconds>.<body>" with the shared secret; header x-clubora-auth. */
export function authHeaders(secret: string, body: string, now = Date.now()): Record<string, string> {
  const ts = String(Math.floor(now / 1000));
  return { "x-clubora-ts": ts, "x-clubora-auth": createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex") };
}

/** Checks the auth headers: right secret, within 30 s, not seen before (replay). */
export class AuthCheck {
  private seen = new Map<string, number>();
  constructor(private secret: string, private maxSkewS = 30) {}
  ok(ts: string | null, auth: string | null, body: string, now = Date.now()): boolean {
    if (!ts || !auth || !/^\d+$/.test(ts) || !/^[0-9a-f]{64}$/.test(auth)) return false;
    if (Math.abs(now / 1000 - Number(ts)) > this.maxSkewS) return false;
    const want = Buffer.from(createHmac("sha256", this.secret).update(`${ts}.${body}`).digest("hex"));
    const got = Buffer.from(auth);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
    for (const [k, t] of this.seen) if (t < now - 2 * this.maxSkewS * 1000) this.seen.delete(k);
    if (this.seen.has(auth)) return false;
    this.seen.set(auth, now);
    return true;
  }
}

/** Signer B over the network (the service in src/signer/service.ts). */
export class RemoteOracleSigner implements OracleSigner {
  readonly where = "remote" as const;
  constructor(
    readonly address: Address,
    private url: string,
    private secret: string,
    private chainId: number,
    private oracle: Address,
    private fetcher: typeof fetch = fetch,
  ) {}

  private async call(path: string, payload: unknown): Promise<any> {
    const body = JSON.stringify(payload);
    const res = await this.fetcher(`${this.url.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders(this.secret, body) },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const out = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(`signer B refused: ${out.error ?? `HTTP ${res.status}`}`);
    return out;
  }

  async sign(r: SignRequest): Promise<Hex> {
    const out = await this.call("/v1/sign", { chainId: this.chainId, oracle: this.oracle, request: r });
    return out.signature as Hex;
  }

  /** the service's own view: its address, chain and oracle (checked at worker start) */
  static async info(url: string, secret: string, fetcher: typeof fetch = fetch): Promise<{ address: Address; chainId: number; oracle: Address }> {
    const body = "{}";
    const res = await fetcher(`${url.replace(/\/$/, "")}/v1/info`, { method: "POST", headers: { "content-type": "application/json", ...authHeaders(secret, body) }, body, signal: AbortSignal.timeout(10_000) });
    const out = (await res.json().catch(() => ({}))) as { error?: string; address: Address; chainId: number; oracle: Address };
    if (!res.ok) throw new Error(`signer B: ${out.error ?? `HTTP ${res.status}`}`);
    return out;
  }
}
