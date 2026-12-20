import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";

/**
 * What the two oracle signers sign (ClubOracle.postDigest / holdDigest / lockDigest, before the
 * Ethereum signed-message prefix). Bound to the chain and the oracle contract.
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

/** start = end = 0 releases the lock (N-091) */
export function lockDigestRaw(chainId: number, oracle: Address, clubId: Hex, start: bigint, end: bigint, nonce: bigint): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "uint64" }, { type: "uint64" }, { type: "uint64" }],
      ["CLUBORA_LOCK_V1", BigInt(chainId), oracle, clubId, start, end, nonce],
    ),
  );
}

/** One request to an oracle signer. Numbers travel as decimal strings. */
export type SignRequest =
  | { kind: "post"; clubId: Hex; px1e8: string; resultId: string }
  | { kind: "hold"; clubId: Hex; held: boolean; nonce: string }
  | { kind: "lock"; clubId: Hex; start: string; end: string; nonce: string };

export function digestFor(chainId: number, oracle: Address, r: SignRequest): Hex {
  if (r.kind === "post") return postDigestRaw(chainId, oracle, r.clubId, BigInt(r.px1e8), BigInt(r.resultId));
  if (r.kind === "hold") return holdDigestRaw(chainId, oracle, r.clubId, r.held, BigInt(r.nonce));
  return lockDigestRaw(chainId, oracle, r.clubId, BigInt(r.start), BigInt(r.end), BigInt(r.nonce));
}
