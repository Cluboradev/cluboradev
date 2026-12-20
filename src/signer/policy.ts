import type { Address, Hex } from "viem";
import type { SignRequest } from "./digests.ts";

/**
 * Signer B's own rules (N-093). It checks every request against the chain itself, so a worker
 * that is compromised cannot get it to sign anything the contract would refuse, or sign faster
 * than the contract allows:
 * - only its configured chain and ClubOracle;
 * - post: resultId above the club's last on-chain id; once a club has a price, at most ±15% from
 *   it, and not before ClubOracle's interval after the last post (read from the chain at start:
 *   10 minutes on mainnet; a quarter of it, at most 30 s, early allowed for the send);
 * - hold and lock: nonce above the on-chain nonce;
 * - lock (N-114): a new or moved lock runs the full 6 days (end = start + 6 days, start no more
 *   than 2 minutes in the past) and no more than 30 days ahead; a lock in effect keeps its start
 *   and its end is never brought earlier; a release (start = end = 0) is signed, since releasing
 *   after the result and converged price is the worker's job (oracle trust, SECURITY.md I-5);
 * - rate limits: per club, at most (10 minutes / interval) + 2 post signatures (3 on mainnet), 10
 *   hold and 10 lock signatures per 10 minutes, and 900
 *   signatures in all per 10 minutes (a first pass posts about 280 prices).
 * It does not judge whether a price is right: that stays with the results pipeline (honest limits).
 */
export interface ChainView {
  price(clubId: Hex): Promise<{ px: bigint; updatedAt: bigint; resultId: bigint; holdNonce: bigint }>;
  lock(clubId: Hex): Promise<{ start: bigint; end: bigint; nonce: bigint }>;
}

export const POLICY = {
  maxMovePct: 15n,
  minPostIntervalS: 600,
  earlyS: 30,
  maxLockS: 6 * 86_400,
  maxLeadS: 30 * 86_400,
  lockBackdateS: 120,
  windowMs: 10 * 60_000,
  perClub: { post: 3, hold: 10, lock: 10 },
  total: 900,
} as const;

const isHex32 = (h: unknown): h is Hex => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const isUint = (s: unknown): s is string => typeof s === "string" && /^\d{1,30}$/.test(s);

export class SignerPolicy {
  private log: { at: number; kind: string; club: string }[] = [];
  private intervalS: number;
  private earlyS: number;
  private postLimit: number;
  constructor(
    private cfg: { chainId: number; oracle: Address; minPostIntervalS?: number },
    private chain: ChainView,
  ) {
    this.intervalS = cfg.minPostIntervalS ?? POLICY.minPostIntervalS;
    this.earlyS = Math.min(POLICY.earlyS, Math.floor(this.intervalS / 4));
    this.postLimit = Math.floor(POLICY.windowMs / 1000 / this.intervalS) + 2;
  }

  /** returns null when the request may be signed, else the reason it is refused */
  async check(chainId: unknown, oracle: unknown, r: SignRequest, nowMs = Date.now()): Promise<string | null> {
    if (chainId !== this.cfg.chainId) return "wrong chain";
    if (typeof oracle !== "string" || oracle.toLowerCase() !== this.cfg.oracle.toLowerCase()) return "wrong oracle";
    if (!r || !isHex32(r.clubId)) return "bad club id";
    const now = BigInt(Math.floor(nowMs / 1000));
    this.log = this.log.filter((x) => x.at > nowMs - POLICY.windowMs);
    if (this.log.length >= POLICY.total) return "rate limit (all clubs)";
    if (r.kind !== "post" && r.kind !== "hold" && r.kind !== "lock") return "unknown kind";
    const recent = this.log.filter((x) => x.club === r.clubId.toLowerCase() && x.kind === r.kind).length;
    if (recent >= (r.kind === "post" ? this.postLimit : POLICY.perClub[r.kind])) return `rate limit (${r.kind} for this club)`;

    if (r.kind === "post") {
      if (!isUint(r.px1e8) || !isUint(r.resultId) || BigInt(r.px1e8) === 0n) return "bad post";
      const p = await this.chain.price(r.clubId);
      if (BigInt(r.resultId) <= p.resultId) return "resultId not above the chain's";
      if (p.px > 0n) {
        const px = BigInt(r.px1e8);
        if (px * 100n > p.px * (100n + POLICY.maxMovePct) || px * 100n < p.px * (100n - POLICY.maxMovePct)) return "move above 15%";
        if (now + BigInt(this.earlyS) < p.updatedAt + BigInt(this.intervalS)) return "within the post interval of the last post";
      }
    } else if (r.kind === "hold") {
      if (typeof r.held !== "boolean" || !isUint(r.nonce)) return "bad hold";
      const p = await this.chain.price(r.clubId);
      if (BigInt(r.nonce) <= p.holdNonce) return "nonce not above the chain's";
    } else {
      if (!isUint(r.start) || !isUint(r.end) || !isUint(r.nonce)) return "bad lock";
      const l = await this.chain.lock(r.clubId);
      if (BigInt(r.nonce) <= l.nonce) return "nonce not above the chain's";
      const start = BigInt(r.start);
      const end = BigInt(r.end);
      const release = start === 0n && end === 0n;
      if (!release) {
        const active = l.start !== 0n && now >= l.start && now < l.end;
        if (active) {
          if (start !== l.start) return "a lock in effect keeps its start";
          if (end < l.end) return "a lock in effect is never shortened";
          if (end > l.start + BigInt(POLICY.maxLockS)) return "lock longer than 6 days";
        } else {
          if (end !== start + BigInt(POLICY.maxLockS)) return "a new lock runs the full 6 days";
          if (start + BigInt(POLICY.lockBackdateS) < now) return "lock start in the past";
          if (start > now + BigInt(POLICY.maxLeadS)) return "lock more than 30 days ahead";
        }
      }
    }
    this.log.push({ at: nowMs, kind: r.kind, club: r.clubId.toLowerCase() });
    return null;
  }
}
