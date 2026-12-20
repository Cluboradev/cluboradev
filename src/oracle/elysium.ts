import { mapLimit } from "../infra/map-limit.ts";
import { encodeFunctionData, type Hex, type Address, type PublicClient, type WalletClient, type LocalAccount } from "viem";
import { LocalOracleSigner, type OracleSigner } from "../signer/signer.ts";
import { clubOracleAbi } from "../chain/abi.ts";
import { onchainClubId } from "../markets/catalog.ts";
import { senderFor, type TxSender } from "../chain/sender.ts";
import type { VenueClient } from "./publisher.ts";

/**
 * oracle-pusher-ely (B§1, B§7): posts Form Prices to ClubOracle with signatures from both signers
 * and a strictly increasing resultId per club. Signer A is a keystore in the worker; signer B is
 * normally its own service on another machine (N-093). The transaction sender is a separate gas
 * wallet (N-053). ClubOracle refuses a post more than 15% from the last price or within 10 minutes
 * of it (N-092): this client clamps to the exact on-chain bound and leaves a club that posted less
 * than 10 minutes ago for a later pass ("deferred", neither sent nor failed).
 */
export { postDigestRaw, holdDigestRaw, lockDigestRaw } from "../signer/digests.ts";

export const toPx1e8 = (px: number) => BigInt(Math.round(px * 1e8));

/** resultIds: millisecond clock, bumped past the last id used for the club. */
export class ResultIds {
  private last = new Map<string, bigint>();
  next(clubId: string, onchainLast = 0n, now = Date.now()): bigint {
    const floor = [this.last.get(clubId) ?? 0n, onchainLast].reduce((a, b) => (a > b ? a : b));
    const id = BigInt(now) > floor ? BigInt(now) : floor + 1n;
    this.last.set(clubId, id);
    return id;
  }
}

/** the mainnet value of ClubOracle.MIN_POST_INTERVAL; a deployment may set less on test chains (N-105) */
export const MIN_POST_INTERVAL_S = 600;
export const MAX_MOVE_PCT = 15n;

/** the on-chain bound for the next post from `last` (ClubOracle.post, N-092) */
export function clampPx1e8(last: bigint, want: bigint): bigint {
  if (last === 0n) return want;
  const hi = (last * (100n + MAX_MOVE_PCT)) / 100n;
  const lo = (last * (100n - MAX_MOVE_PCT) + 99n) / 100n;
  return want > hi ? hi : want < lo ? lo : want;
}

export interface ElysiumOracleDeps {
  chainId: number;
  oracle: Address;
  /** an OracleSigner, or a local account (wrapped as a local signer) */
  signerA: OracleSigner | LocalAccount;
  signerB: OracleSigner | LocalAccount;
  /** unix seconds; defaults to the wall clock (the e2e on a local chain passes the block time) */
  now?: () => number | Promise<number>;
  /** ClubOracle.MIN_POST_INTERVAL of this deployment, in seconds (N-105); default the mainnet 600 */
  minPostIntervalS?: number;
  wallet?: WalletClient; // sender; absent in dry-run
  publicClient?: PublicClient;
  /** RPC URL for batched raw sends (live); without it posts go one by one */
  rpcUrl?: string;
  /** the sender wallet's TxSender; by default the one shared per address in this process (N-106) */
  sender?: TxSender;
  dryRun: boolean;
}

/** raw posts per JSON-RPC batch request */
export const SEND_BATCH = 25;

export class ElysiumOracleClient implements VenueClient {
  readonly dryRun: boolean;
  private ids = new ResultIds();
  private signerA: OracleSigner;
  private signerB: OracleSigner;
  constructor(private d: ElysiumOracleDeps) {
    this.dryRun = d.dryRun;
    const wrap = (x: OracleSigner | LocalAccount): OracleSigner => ("where" in x ? x : new LocalOracleSigner(x, d.chainId, d.oracle));
    this.signerA = wrap(d.signerA);
    this.signerB = wrap(d.signerB);
  }

  async signPost(clubId: string, px1e8: bigint, resultId: bigint) {
    const id = onchainClubId(clubId);
    const req = { kind: "post" as const, clubId: id, px1e8: px1e8.toString(), resultId: resultId.toString() };
    const sigA = await this.signerA.sign(req);
    const sigB = await this.signerB.sign(req);
    return { id, px1e8, sigA, sigB };
  }

  /** per club on chain: last resultId, price and post time; read once (16 at a time), then kept here (N-089) */
  private onchain = new Map<string, { rid: bigint; px: bigint; at: number }>();
  /** compatibility view used by tests: last resultId per club */
  get onchainLast(): Map<string, bigint> {
    return new Map([...this.onchain].map(([k, v]) => [k, v.rid]));
  }

  /**
   * Signs and (live) sends one post per update. The first pass reads each club's last resultId from
   * the chain in parallel; later passes use the ids kept here. Live posts go out back to back with a
   * nonce read once per pass and their receipts are awaited together, so ~280 first posts take seconds, not
   * minutes. A failed or reverted post re-reads that club next time.
   */
  /** the last failure per club (for the alerts: signer B refusal, a revert by name), cleared on success */
  readonly lastError = new Map<string, string>();
  /** clubs whose last post was capped at the ±15% move limit: wanted and posted price */
  readonly capped = new Map<string, { want: number; posted: number }>();

  async push(updates: { clubId: string; px: number }[]) {
    const ok: string[] = [];
    const failed: string[] = [];
    const pc = this.d.publicClient;
    const deferred: string[] = [];
    const missing = pc ? updates.filter((u) => !this.onchain.has(u.clubId)) : [];
    await mapLimit(missing, 16, async (u) => {
      try {
        const id = onchainClubId(u.clubId);
        const rid = (await pc!.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "lastResultId", args: [id] })) as bigint;
        const [px, at] = (await pc!.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [id] })) as readonly [bigint, bigint, boolean];
        this.onchain.set(u.clubId, { rid, px, at: Number(at) });
      } catch (e) {
        console.error(`[oracle-pusher-ely] ${u.clubId}: ${(e as Error).message.split("\n")[0]}`);
      }
    });
    const nowS = Math.floor(this.d.now ? await this.d.now() : Date.now() / 1000);
    const sent: { clubId: string; rid: bigint; hash: Hex }[] = [];
    const queued: { clubId: string; rid: bigint; gas: bigint; data: Hex }[] = [];
    const sender = this.sender();
    let gas: bigint | undefined;
    let gasFirst: bigint | undefined;
    const posted = new Map<string, bigint>();
    for (const u of updates) {
      if (pc && !this.onchain.has(u.clubId)) {
        failed.push(u.clubId);
        continue;
      }
      const cur = this.onchain.get(u.clubId);
      if (cur && cur.px > 0n && nowS < cur.at + (this.d.minPostIntervalS ?? MIN_POST_INTERVAL_S)) {
        deferred.push(u.clubId); // the on-chain post interval (N-092, N-105): next pass
        continue;
      }
      try {
        const rid = this.ids.next(u.clubId, cur?.rid ?? 0n);
        const px1e8 = clampPx1e8(cur?.px ?? 0n, toPx1e8(u.px));
        if (px1e8 !== toPx1e8(u.px)) this.capped.set(u.clubId, { want: u.px, posted: Number(px1e8) / 1e8 });
        else this.capped.delete(u.clubId);
        const s = await this.signPost(u.clubId, px1e8, rid);
        posted.set(u.clubId, px1e8);
        if (this.d.dryRun) {
          this.onchain.set(u.clubId, { rid, px: px1e8, at: nowS });
          ok.push(u.clubId);
          continue;
        }
        if (!sender || !pc) throw new Error("no sender wallet");
        const args = [s.id, s.px1e8, rid, s.sigA, s.sigB] as const;
        // one gas estimate per pass; the posts then go out in order through the wallet's one
        // sender, which also carries this wallet's match locks and holds (N-090, N-106)
        // a club's first post writes new storage and costs more: estimated on its own (N-106)
        const first = !cur || cur.px === 0n;
        const est = async () => ((await pc.estimateContractGas({ address: this.d.oracle, abi: clubOracleAbi, functionName: "post", args, account: sender.address })) * 3n) / 2n;
        const g = first ? (gasFirst ??= await est()) : (gas ??= await est());
        queued.push({ clubId: u.clubId, rid, gas: g, data: encodeFunctionData({ abi: clubOracleAbi, functionName: "post", args }) });
      } catch (e) {
        console.error(`[oracle-pusher-ely] ${u.clubId}: ${(e as Error).message.split("\n")[0]}`);
        this.lastError.set(u.clubId, (e as Error).message.split("\n")[0]!);
        this.onchain.delete(u.clubId);
        failed.push(u.clubId);
      }
    }
    if (queued.length && sender) {
      const res = await sender.sendMany(queued.map((q) => ({ to: this.d.oracle, data: q.data, gas: q.gas })));
      let reported = false;
      queued.forEach((q, i) => {
        const r = res[i]!;
        if ("hash" in r) sent.push({ clubId: q.clubId, rid: q.rid, hash: r.hash });
        else {
          if (!reported) console.error(`[oracle-pusher-ely] ${q.clubId}: ${r.error}`);
          reported = true;
          this.lastError.set(q.clubId, r.error);
          this.onchain.delete(q.clubId);
          failed.push(q.clubId);
        }
      });
    }
    await mapLimit(sent, 16, async (x) => {
      try {
        const rc = pc ? await pc.waitForTransactionReceipt({ hash: x.hash, pollingInterval: 1_000, timeout: 120_000 }) : undefined;
        if (rc && rc.status !== "success") throw new Error(`post reverted (${x.hash})`);
        this.onchain.set(x.clubId, { rid: x.rid, px: posted.get(x.clubId)!, at: nowS });
        ok.push(x.clubId);
        this.lastError.delete(x.clubId);
      } catch (e) {
        console.error(`[oracle-pusher-ely] ${x.clubId}: ${(e as Error).message.split("\n")[0]}`);
        this.lastError.set(x.clubId, (e as Error).message.split("\n")[0]!);
        this.onchain.delete(x.clubId);
        failed.push(x.clubId);
      }
    });
    return { ok, failed, deferred, posted: Object.fromEntries([...posted].map(([k, v]) => [k, Number(v) / 1e8])) };
  }

  /** the sender wallet's one TxSender (N-106): given, or the one shared per address in this process */
  private sender(): TxSender | undefined {
    if (this.d.sender) return this.d.sender;
    const acct = this.d.wallet?.account;
    const local = acct && "signTransaction" in acct && typeof acct.signTransaction === "function" ? (acct as LocalAccount) : undefined;
    if (!local || !this.d.publicClient) return undefined;
    return senderFor(this.d.publicClient, local, this.d.chainId, { rpcUrl: this.d.rpcUrl, log: (m) => console.error(m) });
  }

  private async send(functionName: "setHold" | "setLock", args: readonly unknown[]) {
    if (this.d.dryRun) return undefined;
    const sender = this.sender();
    if (!sender) throw new Error("no sender wallet");
    const hash = await sender.send({ to: this.d.oracle, abi: clubOracleAbi, data: encodeFunctionData({ abi: clubOracleAbi, functionName, args: args as never }) });
    const rc = await this.d.publicClient?.waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: 120_000 });
    if (rc && rc.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
    return hash;
  }

  /** HOLD on chain (B§7 "New opens pause for a club during HOLD"). */
  async setHold(clubId: string, held: boolean) {
    const id = onchainClubId(clubId);
    const last = this.d.publicClient ? ((await this.d.publicClient.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "holdNonce", args: [id] })) as bigint) : 0n;
    const nonce = last + 1n;
    const req = { kind: "hold" as const, clubId: id, held, nonce: nonce.toString() };
    const sigA = await this.signerA.sign(req);
    const sigB = await this.signerB.sign(req);
    await this.send("setHold", [id, held, nonce, sigA, sigB]);
    return { nonce, sigA, sigB };
  }

  /**
   * The price ClubOracle holds per club (0 = none), read 16 at a time; also fills the per-club cache
   * the next push uses. A live publisher starts from this, not from the pushes table, so a fresh
   * deployment gets every price on the first pass (N-091 redeploy).
   */
  async publishedPrices(clubIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const pc = this.d.publicClient;
    if (!pc) return out;
    await mapLimit(clubIds, 16, async (c) => {
      const id = onchainClubId(c);
      const rid = (await pc.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "lastResultId", args: [id] })) as bigint;
      const [px, at] = (await pc.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "priceOf", args: [id] })) as readonly [bigint, bigint, boolean];
      this.onchain.set(c, { rid, px, at: Number(at) });
      if (px > 0n) out.set(c, Number(px) / 1e8);
    });
    return out;
  }

  /** match lock state per club (N-091), 16 reads at a time */
  async lockStates(clubIds: string[]): Promise<Map<string, { start: number; end: number; nonce: bigint; lastEnd: number }>> {
    const out = new Map<string, { start: number; end: number; nonce: bigint; lastEnd: number }>();
    const pc = this.d.publicClient;
    if (!pc) return out;
    await mapLimit(clubIds, 16, async (c) => {
      const l = (await pc.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "lockOf", args: [onchainClubId(c)] })) as readonly [bigint, bigint, bigint, bigint];
      out.set(c, { start: Number(l[0]), end: Number(l[1]), nonce: BigInt(l[2]), lastEnd: Number(l[3]) });
    });
    return out;
  }

  /** sets, moves or extends a club's match lock; start = end = 0 releases it (N-091) */
  async setLock(clubId: string, start: number, end: number, knownNonce?: bigint) {
    const id = onchainClubId(clubId);
    const last =
      knownNonce ??
      (this.d.publicClient ? ((await this.d.publicClient.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "lockOf", args: [id] })) as readonly bigint[])[2]! : 0n);
    const nonce = BigInt(last) + 1n;
    const req = { kind: "lock" as const, clubId: id, start: String(start), end: String(end), nonce: nonce.toString() };
    const sigA = await this.signerA.sign(req);
    const sigB = await this.signerB.sign(req);
    const hash = await this.send("setLock", [id, BigInt(start), BigInt(end), nonce, sigA, sigB]);
    return { nonce, hash };
  }
}
