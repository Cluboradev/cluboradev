import { keccak256, concat, toBytes, type Hex, type Address } from "viem";

/**
 * HyperCore L1 action signing (Tier 1). The action is msgpack-encoded (key order preserved),
 * followed by the nonce (8 bytes BE), the vault flag and, if set, expiresAfter; the keccak hash is
 * the `connectionId` of a "phantom agent" signed with EIP-712 (N-058).
 */
export function msgpack(v: unknown): Uint8Array {
  const out: number[] = [];
  const u8 = (n: number): void => {
    out.push(n & 0xff);
  };
  const be = (n: bigint, bytes: number) => {
    for (let i = bytes - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
  };
  const enc = (x: unknown): void => {
    if (x === null || x === undefined) return u8(0xc0);
    if (x === true) return u8(0xc3);
    if (x === false) return u8(0xc2);
    if (typeof x === "bigint" || (typeof x === "number" && Number.isInteger(x))) {
      const n = BigInt(x as number);
      if (n >= 0n) {
        if (n < 128n) return u8(Number(n));
        if (n < 256n) return u8(0xcc), u8(Number(n));
        if (n < 65536n) return u8(0xcd), be(n, 2);
        if (n < 4294967296n) return u8(0xce), be(n, 4);
        return u8(0xcf), be(n, 8);
      }
      if (n >= -32n) return u8(Number(n) & 0xff);
      if (n >= -128n) return u8(0xd0), be(BigInt.asUintN(8, n), 1);
      if (n >= -32768n) return u8(0xd1), be(BigInt.asUintN(16, n), 2);
      if (n >= -2147483648n) return u8(0xd2), be(BigInt.asUintN(32, n), 4);
      return u8(0xd3), be(BigInt.asUintN(64, n), 8);
    }
    if (typeof x === "number") {
      const b = new DataView(new ArrayBuffer(8));
      b.setFloat64(0, x);
      u8(0xcb);
      for (let i = 0; i < 8; i++) u8(b.getUint8(i));
      return;
    }
    if (typeof x === "string") {
      const s = new TextEncoder().encode(x);
      if (s.length < 32) u8(0xa0 | s.length);
      else if (s.length < 256) u8(0xd9), u8(s.length);
      else if (s.length < 65536) u8(0xda), be(BigInt(s.length), 2);
      else u8(0xdb), be(BigInt(s.length), 4);
      for (const c of s) u8(c);
      return;
    }
    if (Array.isArray(x)) {
      if (x.length < 16) u8(0x90 | x.length);
      else if (x.length < 65536) u8(0xdc), be(BigInt(x.length), 2);
      else u8(0xdd), be(BigInt(x.length), 4);
      for (const e of x) enc(e);
      return;
    }
    if (typeof x === "object") {
      const entries = Object.entries(x as Record<string, unknown>).filter(([, v]) => v !== undefined);
      if (entries.length < 16) u8(0x80 | entries.length);
      else if (entries.length < 65536) u8(0xde), be(BigInt(entries.length), 2);
      else u8(0xdf), be(BigInt(entries.length), 4);
      for (const [k, v] of entries) {
        enc(k);
        enc(v);
      }
      return;
    }
    throw new Error(`msgpack: unsupported ${typeof x}`);
  };
  enc(v);
  return new Uint8Array(out);
}

export function actionHash(action: unknown, nonce: number | bigint, vaultAddress?: Address | null, expiresAfter?: number): Hex {
  const parts: Uint8Array[] = [msgpack(action)];
  const n = new Uint8Array(8);
  new DataView(n.buffer).setBigUint64(0, BigInt(nonce));
  parts.push(n);
  if (vaultAddress) parts.push(new Uint8Array([1]), toBytes(vaultAddress));
  else parts.push(new Uint8Array([0]));
  if (expiresAfter != null) {
    const e = new Uint8Array(9);
    new DataView(e.buffer).setBigUint64(1, BigInt(expiresAfter));
    parts.push(e);
  }
  return keccak256(concat(parts));
}

/** EIP-712 typed data of the phantom agent for an L1 action. */
export function l1TypedData(action: unknown, nonce: number, isMainnet: boolean, vaultAddress?: Address | null) {
  return {
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" as Address },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent" as const,
    message: { source: isMainnet ? "a" : "b", connectionId: actionHash(action, nonce, vaultAddress) },
  };
}

/** User-signed ApproveBuilderFee (needed once per user before orders carry the builder code). */
export function approveBuilderFeeTypedData(builder: Address, maxFeeRate: string, nonce: number, isMainnet: boolean) {
  const signatureChainId = "0x66eee";
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(signatureChainId), verifyingContract: "0x0000000000000000000000000000000000000000" as Address },
    types: {
      "HyperliquidTransaction:ApproveBuilderFee": [
        { name: "hyperliquidChain", type: "string" },
        { name: "maxFeeRate", type: "string" },
        { name: "builder", type: "address" },
        { name: "nonce", type: "uint64" },
      ],
    },
    primaryType: "HyperliquidTransaction:ApproveBuilderFee" as const,
    message: { hyperliquidChain: isMainnet ? "Mainnet" : "Testnet", maxFeeRate, builder, nonce }, // number: the API returns it as JSON
    action: { type: "approveBuilderFee", hyperliquidChain: isMainnet ? "Mainnet" : "Testnet", signatureChainId, maxFeeRate, builder, nonce },
  };
}

/**
 * User-signed sendAsset: moves collateral between the user's own perp dexes (Hyperliquid exchange
 * endpoint "Send Asset"; types from the official Python SDK SEND_ASSET_SIGN_TYPES). Used to put the
 * isolated margin of a Tier-1 order into the flagship's dex and to take it back.
 */
export function sendAssetTypedData(p: { destination: Address; sourceDex: string; destinationDex: string; token: string; amount: string; nonce: number }, isMainnet: boolean) {
  const signatureChainId = "0x66eee";
  const hyperliquidChain = isMainnet ? "Mainnet" : "Testnet";
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(signatureChainId), verifyingContract: "0x0000000000000000000000000000000000000000" as Address },
    types: {
      "HyperliquidTransaction:SendAsset": [
        { name: "hyperliquidChain", type: "string" },
        { name: "destination", type: "string" },
        { name: "sourceDex", type: "string" },
        { name: "destinationDex", type: "string" },
        { name: "token", type: "string" },
        { name: "amount", type: "string" },
        { name: "fromSubAccount", type: "string" },
        { name: "nonce", type: "uint64" },
      ],
    },
    primaryType: "HyperliquidTransaction:SendAsset" as const,
    message: { hyperliquidChain, destination: p.destination.toLowerCase(), sourceDex: p.sourceDex, destinationDex: p.destinationDex, token: p.token, amount: p.amount, fromSubAccount: "", nonce: p.nonce },
    action: { type: "sendAsset", hyperliquidChain, signatureChainId, destination: p.destination.toLowerCase(), sourceDex: p.sourceDex, destinationDex: p.destinationDex, token: p.token, amount: p.amount, fromSubAccount: "", nonce: p.nonce },
  };
}

/** a 65-byte signature as Hyperliquid's {r, s, v} */
export const splitSig = (sig: Hex) => ({ r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) });

