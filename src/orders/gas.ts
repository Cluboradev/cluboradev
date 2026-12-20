import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256, numberToHex, pad, type Abi, type Address, type Hex, type PublicClient, type StateOverride } from "viem";
import { erc20Abi, perpEngineAbi, liquidityPoolAbi } from "../chain/abi.ts";
import { revertName } from "../chain/revert.ts";
import { withGasMargin } from "../chain/sender.ts";
import { OrderError } from "./build.ts";

/**
 * Gas limits for the Tier 2 transactions POST /v1/orders returns (N-110, owner decision
 * 2026-12-11): the estimate × 1.5, the same margin the worker's TxSender adds, so a user's wallet
 * never sends a bare estimate. A close estimated while the position is level takes the cheap
 * branch; a second later the rate between longs and shorts can put it ahead and close then also pays from the pool
 * (+17,138 gas on 46630). A bare estimate runs out of gas there; × 1.5 covers it.
 */
export { withGasMargin };

export interface UnsignedTx {
  to: Address;
  data: Hex;
  value: string;
  note: string;
  /** gas limit (decimal string): the estimate × 1.5 */
  gas?: string;
}

const ORDER_ABI = [...erc20Abi, ...perpEngineAbi, ...liquidityPoolAbi] as Abi;

/**
 * Estimates each transaction from the user's address in order. A later one is estimated as if the
 * earlier ones had landed: after `approve`, the token's allowance is overridden for the estimate
 * (the open cannot be estimated otherwise until the approve is mined). A transaction that would
 * revert is refused with its error by name (e.g. "open position would revert:
 * ERC20InsufficientBalance(...)"), so the user is not asked to sign a failing transaction.
 */
export async function addGasLimits(pc: PublicClient, user: Address, txs: UnsignedTx[]): Promise<UnsignedTx[]> {
  const overrides: StateOverride = [];
  const out: UnsignedTx[] = [];
  for (const tx of txs) {
    let est: bigint;
    try {
      est = await pc.estimateGas({ account: user, to: tx.to, data: tx.data, ...(overrides.length ? { stateOverride: overrides } : {}) });
    } catch (e) {
      const name = revertName(e, ORDER_ABI);
      if (name || /revert/i.test((e as Error).message)) throw new OrderError(`${tx.note} would revert: ${name ?? "no reason given"}`);
      throw e;
    }
    out.push({ ...tx, gas: withGasMargin(est).toString() });
    const approve = asApprove(tx.data);
    if (approve) {
      const [spender, amount] = approve;
      const have = await pc.readContract({ address: tx.to, abi: erc20Abi, functionName: "allowance", args: [user, spender] });
      if (have < amount) {
        const slot = await allowanceSlot(pc, tx.to, user, spender);
        if (!slot) throw new OrderError(`cannot estimate after ${tx.note}: the token's allowance storage is not a known layout`);
        const prior = overrides.find((o) => o.address.toLowerCase() === tx.to.toLowerCase());
        const diff = { slot, value: pad(numberToHex(amount), { size: 32 }) };
        if (prior) prior.stateDiff = [...(prior.stateDiff ?? []), diff];
        else overrides.push({ address: tx.to, stateDiff: [diff] });
      }
    }
  }
  return out;
}

function asApprove(data: Hex): readonly [Address, bigint] | undefined {
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data });
    return d.functionName === "approve" ? (d.args as readonly [Address, bigint]) : undefined;
  } catch {
    return undefined;
  }
}

// OpenZeppelin 5 ERC20Upgradeable (ERC-7201 namespace "openzeppelin.storage.ERC20"): _allowances is its second field
const OZ5_ERC20_BASE = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const knownLayout = new Map<string, bigint>(); // token → mapping slot that answered

const mapSlot = (key: Address, slot: bigint | Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: typeof slot === "bigint" ? "uint256" : "bytes32" }], [key, slot as never]));

/**
 * The storage slot of allowance[owner][spender]: Solidity mapping layout at slots 0–20 or OZ 5's
 * namespaced ERC20, each tried with an eth_call of allowance() under a state override (read only).
 */
export async function allowanceSlot(pc: PublicClient, token: Address, owner: Address, spender: Address): Promise<Hex | undefined> {
  const at = (base: bigint) => mapSlot(spender, mapSlot(owner, base));
  const marker = 0xc1ab0_0000_0000_0001n;
  const answers = async (base: bigint) => {
    try {
      const r = await pc.call({
        to: token,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [owner, spender] }),
        stateOverride: [{ address: token, stateDiff: [{ slot: at(base), value: pad(numberToHex(marker), { size: 32 }) }] }],
      });
      return r.data !== undefined && BigInt(r.data) === marker;
    } catch {
      return false;
    }
  };
  const k = token.toLowerCase();
  const cached = knownLayout.get(k);
  if (cached !== undefined && (await answers(cached))) return at(cached);
  for (const base of [OZ5_ERC20_BASE + 1n, ...Array.from({ length: 21 }, (_, i) => BigInt(i))]) {
    if (await answers(base)) {
      knownLayout.set(k, base);
      return at(base);
    }
  }
  return undefined;
}
