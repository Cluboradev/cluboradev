import { encodeAbiParameters, keccak256, type Hex, type Address, type PublicClient, type WalletClient, type LocalAccount } from "viem";
import { clubOracleAbi } from "../chain/abi.ts";
import { onchainClubId } from "../markets/catalog.ts";
import type { VenueClient } from "./publisher.ts";

/**
 * oracle-pusher-ely (B§1, B§7): posts Form Prices to ClubOracle with signatures from both signer
 * keys and a strictly increasing resultId per club. The keys come from the env file the operator
 * fills (ORACLE_SIGNER_A_KEY / ORACLE_SIGNER_B_KEY); the transaction sender is a separate
 * gas wallet (ELY_PUSHER_KEY) (N-053).
 */
export function postDigestRaw(chainId: number, oracle: Address, clubId: Hex, px1e8: bigint, resultId: bigint): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint64" }],
      ["CLUBORA_POST_V1", BigInt(chainId), oracle, clubId, px1e8, resultId],
    ),
  );
}

export function holdDigestRaw(chainId: number, oracle: Address, clubId: Hex, held: boolean, nonce: bigint): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "bool" }, { type: "uint64" }],
      ["CLUBORA_HOLD_V1", BigInt(chainId), oracle, clubId, held, nonce],
    ),
  );
}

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

export interface ElysiumOracleDeps {
  chainId: number;
  oracle: Address;
  signerA: LocalAccount;
  signerB: LocalAccount;
  wallet?: WalletClient; // sender; absent in dry-run
  publicClient?: PublicClient;
  dryRun: boolean;
}

export class ElysiumOracleClient implements VenueClient {
  readonly dryRun: boolean;
  private ids = new ResultIds();
  constructor(private d: ElysiumOracleDeps) {
    this.dryRun = d.dryRun;
  }

  async signPost(clubId: string, px: number, resultId: bigint) {
    const id = onchainClubId(clubId);
    const raw = postDigestRaw(this.d.chainId, this.d.oracle, id, toPx1e8(px), resultId);
    const sigA = await this.d.signerA.signMessage({ message: { raw } });
    const sigB = await this.d.signerB.signMessage({ message: { raw } });
    return { id, px1e8: toPx1e8(px), sigA, sigB };
  }

  async push(updates: { clubId: string; px: number }[]) {
    const ok: string[] = [];
    const failed: string[] = [];
    for (const u of updates) {
      try {
        const onchainLast = this.d.publicClient
          ? ((await this.d.publicClient.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "lastResultId", args: [onchainClubId(u.clubId)] })) as bigint)
          : 0n;
        const rid = this.ids.next(u.clubId, onchainLast);
        const s = await this.signPost(u.clubId, u.px, rid);
        if (!this.d.dryRun) {
          if (!this.d.wallet?.account) throw new Error("no sender wallet");
          const hash = await this.d.wallet.writeContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "post", args: [s.id, s.px1e8, rid, s.sigA, s.sigB], chain: null, account: this.d.wallet.account });
          await this.d.publicClient?.waitForTransactionReceipt({ hash });
        }
        ok.push(u.clubId);
      } catch (e) {
        console.error(`[oracle-pusher-ely] ${u.clubId}: ${(e as Error).message}`);
        failed.push(u.clubId);
      }
    }
    return { ok, failed };
  }

  /** HOLD on chain (B§7 "New opens pause for a club during HOLD"). */
  async setHold(clubId: string, held: boolean) {
    const id = onchainClubId(clubId);
    const last = this.d.publicClient ? ((await this.d.publicClient.readContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "holdNonce", args: [id] })) as bigint) : 0n;
    const nonce = last + 1n;
    const raw = holdDigestRaw(this.d.chainId, this.d.oracle, id, held, nonce);
    const sigA = await this.d.signerA.signMessage({ message: { raw } });
    const sigB = await this.d.signerB.signMessage({ message: { raw } });
    if (!this.d.dryRun && this.d.wallet?.account) {
      const hash = await this.d.wallet.writeContract({ address: this.d.oracle, abi: clubOracleAbi, functionName: "setHold", args: [id, held, nonce, sigA, sigB], chain: null, account: this.d.wallet.account });
      await this.d.publicClient?.waitForTransactionReceipt({ hash });
    }
    return { nonce, sigA, sigB };
  }
}
