import { BaseError, ContractFunctionRevertedError, decodeErrorResult, type Abi, type Hex } from "viem";

/**
 * A revert by name: "BadLock()", "TooSoon()", "Error: <reason>" or "Panic(17)". From a viem error
 * that already decoded it, or from the raw revert data anywhere in the error chain (an RPC
 * eth_estimateGas / eth_call error) decoded against the given ABI. undefined when there is none.
 */
export function revertName(e: unknown, abi: Abi | readonly unknown[] = []): string | undefined {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (r?.data?.errorName) return fmt(r.data.errorName, r.data.args);
  }
  const data = revertData(e);
  if (!data) return undefined;
  try {
    const d = decodeErrorResult({ abi: abi as Abi, data });
    return d.errorName === "Error" ? `Error: ${String(d.args?.[0] ?? "")}` : fmt(d.errorName, d.args);
  } catch {
    return `unknown error ${data.slice(0, 10)}`;
  }
}

const fmt = (name: string, args?: readonly unknown[]) => `${name}(${(args ?? []).map((a) => String(a)).join(", ")})`;

/** the first revert data (0x + 4-byte selector at least) in the error or its causes */
export function revertData(e: unknown): Hex | undefined {
  const seen = new Set<unknown>();
  let x: unknown = e;
  while (x && typeof x === "object" && !seen.has(x)) {
    seen.add(x);
    const o = x as { data?: unknown; cause?: unknown; details?: unknown };
    for (const v of [o.data, (o.data as { data?: unknown } | undefined)?.data]) if (typeof v === "string" && /^0x[0-9a-fA-F]{8}/.test(v)) return v as Hex;
    if (typeof o.details === "string") {
      // anvil: "execution reverted: custom error 0x<selector>: <args hex>"
      const c = /custom error (0x[0-9a-fA-F]{8}):\s*([0-9a-fA-F]*)/.exec(o.details);
      if (c) return `${c[1]}${c[2]}` as Hex;
      const m = /0x[0-9a-fA-F]{8,}/.exec(o.details);
      if (m) return m[0] as Hex;
    }
    x = o.cause;
  }
  return undefined;
}
