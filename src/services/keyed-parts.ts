/**
 * The worker's keyed parts and whether each started (N-089). Printed at start so the operator sees
 * at once what runs, in which mode, and why a part is off. Addresses are public; no key is shown.
 */
export type Role = "ORACLE_SIGNER_A" | "ORACLE_SIGNER_B" | "ELY_PUSHER" | "WINDOW_KEEPER" | "LIQUIDATOR";

export interface KeyedInput {
  dry: boolean;
  rpc: boolean;
  oracle?: string;
  pool?: string;
  engine?: string;
  /** loaded account address per role */
  accounts: Partial<Record<Role, string>>;
  /** why a role has no account: not set, or the keystore failed to open */
  missing: Partial<Record<Role, string>>;
  /** signer B: its own service on another machine (N-093), or a local keystore */
  signerBRemote?: string;
}

export interface KeyedPart {
  name: "oracle pusher" | "window keeper" | "liquidator";
  started: boolean;
  mode: "live" | "dry run" | "checks only" | "off";
  why: string;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function keyedParts(i: KeyedInput): KeyedPart[] {
  const why = (r: Role) => i.missing[r] ?? (r === "ORACLE_SIGNER_B" ? "ORACLE_SIGNER_B_URL (signer B service) or ORACLE_SIGNER_B_KEYSTORE not set" : `${r}_KEYSTORE not set`);
  const signerB = (b: string) => (i.signerBRemote ? `${short(b)} (signer B service at ${i.signerBRemote})` : `${short(b)} (local keystore)`);
  const parts: KeyedPart[] = [];

  // oracle pusher: both signers always; the sender only when live
  {
    const a = i.accounts.ORACLE_SIGNER_A;
    const b = i.accounts.ORACLE_SIGNER_B;
    const p = i.accounts.ELY_PUSHER;
    const no = !i.oracle ? "ELYSIUM_ORACLE not set" : !i.rpc ? "ELYSIUM_RPC_URL not set" : !a ? why("ORACLE_SIGNER_A") : !b ? why("ORACLE_SIGNER_B") : !i.dry && !p ? `${why("ELY_PUSHER")} (the sender; DRY_RUN=1 records without it)` : undefined;
    parts.push(
      no
        ? { name: "oracle pusher", started: false, mode: "off", why: no }
        : i.dry
          ? { name: "oracle pusher", started: true, mode: "dry run", why: `signs with ${short(a!)} and ${signerB(b!)}, records each changed price and planned match lock, sends nothing` }
          : { name: "oracle pusher", started: true, mode: "live", why: `signs with ${short(a!)} and ${signerB(b!)}, posts prices and match locks from ${short(p!)}` },
    );
  }

  // window keeper: opens result windows on chain, live only
  {
    const k = i.accounts.WINDOW_KEEPER;
    const no = !i.pool ? "ELYSIUM_POOL not set" : !i.rpc ? "ELYSIUM_RPC_URL not set" : !k ? why("WINDOW_KEEPER") : i.dry ? "dry run: result windows are opened only with DRY_RUN=0" : undefined;
    parts.push(no ? { name: "window keeper", started: false, mode: "off", why: no } : { name: "window keeper", started: true, mode: "live", why: `opens result windows from ${short(k!)}` });
  }

  // liquidator: always checks; liquidates live with its key
  {
    const l = i.accounts.LIQUIDATOR;
    const no = !i.engine ? "ELYSIUM_ENGINE not set" : !i.rpc ? "ELYSIUM_RPC_URL not set" : undefined;
    parts.push(
      no
        ? { name: "liquidator", started: false, mode: "off", why: no }
        : i.dry
          ? { name: "liquidator", started: true, mode: "checks only", why: "dry run: finds liquidatable positions, sends nothing" }
          : !l
            ? { name: "liquidator", started: true, mode: "checks only", why: `${why("LIQUIDATOR")}: finds liquidatable positions, cannot send` }
            : { name: "liquidator", started: true, mode: "live", why: `liquidates and settles queued closes from ${short(l)}` },
    );
  }
  return parts;
}

export function formatKeyedParts(parts: KeyedPart[]): string {
  return ["keyed parts:", ...parts.map((p) => `  ${p.name.padEnd(14)} ${(p.started ? "STARTED" : "NOT STARTED").padEnd(12)} ${p.mode === "off" ? "" : `[${p.mode}] `}${p.why}`)].join("\n");
}

/** Runs fn, waits ms, runs it again: a pass never starts before the last one ended (N-089). */
/** each loop's last finished pass (ms) and its failures in a row, read by the alert watch (docs/alerts.md) */
export const loopBeats = new Map<string, { at: number; every: number; failsInRow: number; lastError?: string }>();

export function loop(fn: () => Promise<void>, ms: number, label: string): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      await fn();
      loopBeats.set(label, { at: Date.now(), every: ms, failsInRow: 0 });
    } catch (e) {
      console.error(`[${label}]`, (e as Error).message);
      const b = loopBeats.get(label);
      loopBeats.set(label, { at: Date.now(), every: ms, failsInRow: (b?.failsInRow ?? 0) + 1, lastError: (e as Error).message.split("\n")[0] });
    }
    if (!stopped) (timer = setTimeout(run, ms)).unref?.();
  };
  void run();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
