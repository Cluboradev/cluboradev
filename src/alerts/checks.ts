import type { Alerter } from "./alerter.ts";
import type { AlertText } from "./format.ts";

/**
 * Clubora's error and risk checks (docs/alerts.md has the table: name, trigger, threshold and why,
 * who acts, when it clears). Each check turns what the worker or the API sees into raise/clear calls;
 * the Alerter makes it one post per change. Thresholds by name, overridable in .env.
 */
export const LIMITS = {
  /** a loop is stalled when it has not finished a pass for 4 of its intervals, and at least 2 minutes */
  stalledMinMs: 120_000,
  stalledFactor: 4,
  /** a loop that throws 5 passes in a row (single failures retry by themselves) */
  loopFailsInRow: 5,
  /** checks in a row (one a minute) before signer B is called down: short blips are normal */
  signerBChecks: 3,
  /** price posts of a club failing this many passes in a row */
  postFailsInRow: 3,
  /** HIP-3 setOracle of a dex failing this many 3 s passes in a row (about 30 s): marks go stale after 10 s */
  hip3PushFailsInRow: 10,
  /** Hyperliquid: "The builder must have at least 100 USDC in perps account value" */
  hip3BuilderMinUsdc: 100,
  /** keeper actions (settle, processWithdraw, liquidate) failing this many passes in a row */
  keeperFailsInRow: 3,
  /** match lock cap (N-091/N-114: a lock runs at most 6 days) and the warning before it */
  lockCapS: 6 * 86_400,
  lockWarnLeftS: 24 * 3_600,
  /** the worker's heartbeat (read by the API) older than this: worker down */
  workerBeatMaxMs: 180_000,
  /** the chain RPC failing this long: rpc-down */
  rpcDownMs: 5 * 60_000,
  /** API 5xx answers in 5 minutes: raise at 5, clear under 2 */
  apiErrorsWindowMs: 5 * 60_000,
  apiErrorsRaise: 5,
  apiErrorsClear: 2,
};

export const WHO = {
  dev: "Dev checks.",
  now: "Tell the owner and the dev at once.",
};

/** raises every alert in `active`, clears the open ones with this prefix that are not in it */
export async function syncPrefix(al: Alerter, prefix: string, active: AlertText[], reason?: string) {
  const want = new Set(active.map((a) => a.name));
  for (const a of active) await al.raise(a);
  for (const name of Object.keys(await al.open())) if (name.startsWith(prefix) && !want.has(name)) await al.clear(name, reason);
}

const NICE: Record<string, string> = {
  "oracle-pusher-ely": "pusher",
  "match-locks": "match-locks",
  "indexer/liquidator": "liquidator",
  "window-keeper": "window-keeper",
};
const IMPACT: Record<string, string> = {
  "oracle-pusher-ely": "Form Prices are not being posted on chain.",
  "match-locks": "Match locks are not being set or released.",
  "indexer/liquidator": "Liquidations and queued closes are not being processed.",
  "window-keeper": "Result windows and queued pool withdrawals are not being processed.",
};

/** worker loops: stalled (no finished pass) or failing (throws every pass) */
export async function checkLoops(al: Alerter, beats: Map<string, { at: number; every: number; failsInRow: number; lastError?: string }>, now: number) {
  for (const [label, b] of beats) {
    if (!(label in NICE)) continue;
    const n = NICE[label]!;
    const limit = Math.max(LIMITS.stalledMinMs, b.every * LIMITS.stalledFactor);
    const mins = Math.round((now - b.at) / 60_000);
    await al.set(now - b.at > limit, { name: `${n}-stalled`, level: "act", what: `The worker's ${n} loop has not finished a pass for ${mins} minutes. ${IMPACT[label]}`, who: "Dev checks the worker window and restarts the worker if it is stuck." }, "it is running again");
    await al.set(b.failsInRow >= LIMITS.loopFailsInRow, { name: `${n}-failing`, level: "warn", what: `The worker's ${n} loop failed ${b.failsInRow} passes in a row: ${b.lastError ?? "error"}. ${IMPACT[label]}`, who: "Dev checks the worker log." }, "it passes again");
  }
}

/** signer B's service, through the SSH tunnel: the worker asks it every minute */
export async function checkSignerB(al: Alerter, ok: boolean, error?: string) {
  const down = al.streak("signer-b", !ok, LIMITS.signerBChecks);
  const tunnel = !!error && /ECONNREFUSED|Unable to connect|ConnectionRefused|connect/i.test(error);
  await al.set(
    down,
    {
      name: "signer-b-down",
      level: "act",
      what: tunnel
        ? `Signer B cannot be reached: the SSH tunnel to the signer server (port 8788) is not open. Prices, match locks and holds cannot be signed.`
        : `Signer B answered with an error for ${LIMITS.signerBChecks} minutes (${error ?? "no answer"}). Prices, match locks and holds cannot be signed.`,
      who: tunnel ? "Dev checks the tunnel loop on the Mac and the signer-b tmux on the server." : "Dev checks the signer-b tmux on the server.",
    },
    "signer B answers again",
  );
}

/** price posts: a club failing passes in a row; signer B refusing is a disagreement between the signers */
export async function checkPosts(al: Alerter, failed: string[], ok: string[], lastError: Map<string, string>, capped: Map<string, { want: number; posted: number }>) {
  for (const c of failed) {
    const err = lastError.get(c) ?? "unknown error";
    const signer = /signer B refused/i.test(err);
    // a disagreement between the signers is raised at once, the first time (N-132); other failures after a streak
    const bad = al.streak(`post:${c}`, true, signer ? 1 : LIMITS.postFailsInRow);
    if (!bad) continue;
    if (signer)
      await al.raise({ name: `signer-disagree-${c}`, level: "act", what: `Signer B refused to co-sign ${c}'s Form Price that signer A signed (${err.replace(/^signer B refused:\s*/i, "")}). The price is not posted.`, who: "Dev checks both signers' prices and signer B's log. Do not override." });
    else {
      const why = /TooSoon|interval/i.test(err) ? "the post interval limit" : /MoveTooLarge/i.test(err) ? "the 15% move limit" : err;
      await al.raise({ name: `price-post-failing-${c}`, level: "warn", what: `${c}'s Form Price failed to post ${LIMITS.postFailsInRow} times in a row (${why}).`, who: "Dev checks the pusher log and the wallet's gas." });
    }
  }
  for (const c of ok) {
    al.streak(`post:${c}`, false);
    await al.clear(`signer-disagree-${c}`, "posted");
    await al.clear(`price-post-failing-${c}`, "posted");
  }
  await syncPrefix(
    al,
    "price-move-capped-",
    [...capped].map(([c, x]) => ({ name: `price-move-capped-${c}`, level: "warn" as const, what: `${c}'s Form Price moved more than 15% (to ${x.want.toFixed(2)}). The post was capped at ${x.posted.toFixed(2)}; the rest follows in the next posts, one interval apart.`, who: "No action needed if a big result explains it. If not, dev checks the result." })),
    "caught up",
  );
}

/**
 * Oracle writes sent by any wallet but our pusher (N-132). Every post, hold and lock carries both signers'
 * signatures, and only the pusher sends them, so one sent by another wallet means a signer key (or a
 * signed message) is in use outside Clubora. Each stays open for 24 hours from when it was seen.
 */
export async function checkOracleSenders(al: Alerter, foreign: { tx: string; from: string; what: string; seenAt: number }[], now: number) {
  await syncPrefix(
    al,
    "oracle-post-unusual-",
    foreign
      .filter((f) => now - f.seenAt < 24 * 3600_000)
      .map((f) => ({ name: `oracle-post-unusual-${f.tx.slice(2, 10)}`, level: "act" as const, what: `An oracle ${f.what} with both signatures was sent by ${f.from}, not by Clubora's pusher (tx ${f.tx}). A signer key may be in use outside Clubora.`, who: "Dev and the owner now: stop the signer sessions, check both signer machines, and compare the post with the worker's prices." })),
    "24 hours passed",
  );
}

/**
 * Changes scheduled on the timelock (review L-27). Only the owner wallet can schedule, and every change
 * waits out the delay (48 hours on mainnet) before it can run, so this alert gives everyone that time to
 * look. The owner's own changes raise it too: that is the point, the alert is the public notice. It stays
 * open until the change's delay has passed.
 */
export async function checkTimelockSchedules(al: Alerter, scheduled: { id: string; target: string; selector: string; readyAt: number; tx: string }[], nowS: number) {
  await syncPrefix(
    al,
    "timelock-scheduled-",
    scheduled
      .filter((s) => nowS < s.readyAt)
      .map((s) => ({ name: `timelock-scheduled-${s.id.slice(2, 10)}`, level: "act" as const, what: `A change was scheduled on the timelock: call ${s.selector} on ${s.target} (tx ${s.tx}). It can run from ${new Date(s.readyAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC.`, who: "The owner confirms it was theirs. If not, the owner wallet is in use outside Clubora: the owner cancels it on the timelock now, and dev checks the wallet." })),
    "its delay passed",
  );
}

/** match locks near the 6-day cap: the lock ends on its own at the cap, result applied or not */
export async function checkLocks(al: Alerter, locks: { clubId: string; start: number; end: number }[], nowS: number) {
  const near = locks.filter((l) => l.start > 0 && nowS >= l.start && nowS < l.end && l.start + LIMITS.lockCapS - nowS <= LIMITS.lockWarnLeftS);
  await syncPrefix(
    al,
    "lock-near-cap-",
    near.map((l) => ({ name: `lock-near-cap-${l.clubId}`, level: "warn" as const, what: `${l.clubId} has been locked for its match for ${((nowS - l.start) / 86_400).toFixed(1)} days. The lock ends on its own at the 6-day cap in ${Math.max(0, Math.round((l.start + LIMITS.lockCapS - nowS) / 3_600))} h, with or without the result.`, who: "Dev checks why the result has not been applied (sources, holds)." })),
    "released",
  );
}

/** keeper actions failing in a row: queued closes, queued pool withdrawals, liquidations */
export async function checkKeeper(al: Alerter, kind: "close" | "withdrawal" | "liquidation", failed: string[], done: string[]) {
  const spec = {
    close: { name: "close-not-settled", level: "warn" as const, what: (id: string) => `Queued close of position ${id} failed to settle ${LIMITS.keeperFailsInRow} times in a row after the match lock ended. The trader is waiting for the payout.` },
    withdrawal: { name: "withdrawal-not-paid", level: "warn" as const, what: (id: string) => `Queued pool withdrawal ${id} failed to pay ${LIMITS.keeperFailsInRow} times in a row after its result window closed. The LP is waiting for the payout.` },
    liquidation: { name: "liquidation-failing", level: "act" as const, what: (id: string) => `Liquidating position ${id} failed ${LIMITS.keeperFailsInRow} times in a row. The pool carries the loss while it stays open.` },
  }[kind];
  for (const id of failed) if (al.streak(`${kind}:${id}`, true, LIMITS.keeperFailsInRow)) await al.raise({ name: `${spec.name}-${id}`, level: spec.level, what: spec.what(id), who: kind === "liquidation" ? "Dev checks the liquidator log and its gas at once." : "Dev checks the keeper log and the keeper wallet's gas." });
  for (const id of done) {
    al.streak(`${kind}:${id}`, false);
    await al.clear(`${spec.name}-${id}`, kind === "liquidation" ? "liquidated" : kind === "close" ? "settled" : "paid");
  }
}

/** keeper wallets low on gas: the only alert that shows a full address (it must be topped up) */
export async function checkGas(al: Alerter, wallets: { role: string; address: string; balance: number }[], min: number, symbol: string) {
  for (const w of wallets)
    await al.set(w.balance < min, { name: `gas-low-${w.role}`, level: "warn", what: `The ${w.role} wallet has ${w.balance.toFixed(4)} ${symbol} left, under ${min} ${symbol}. Address: ${w.address}`, who: `Top up the ${w.role} wallet.`, keepAddress: w.address }, "topped up");
}

/**
 * results that never arrived: games past their play window (a day; test cricket six) with no result applied.
 * One alert for all of them (a source outage leaves dozens), with the count and the newest few.
 */
export async function checkMissingResults(al: Alerter, missing: { id: string; startTs: Date }[]) {
  const show = missing.slice(0, 5).map((m) => `${m.id} (kicked off ${m.startTs.toISOString().slice(0, 16).replace("T", " ")} UTC)`);
  await al.set(
    missing.length > 0,
    {
      name: "results-missing",
      level: "warn",
      what: `${missing.length} game(s) of the last 14 days are past their playing time with no result applied: ${show.join("; ")}${missing.length > 5 ? `; and ${missing.length - 5} more` : ""}. Their clubs stay locked until the 6-day cap and their Form Price waits.`,
      who: "Dev checks the result sources for these games (one source only, renamed teams, postponed).",
    },
    "every recent result has arrived",
  );
}

/** the pool's value under its floor; the operations and insurance reserve under its floor */
export async function checkPool(al: Alerter, navUsdc: number, minUsdc: number, reserve?: { usdc: number; min: number }) {
  await al.set(navUsdc < minUsdc, { name: "pool-low", level: "warn", what: `The liquidity pool holds ${Math.round(navUsdc).toLocaleString("en-US")} USDC of value, under its floor of ${minUsdc.toLocaleString("en-US")}. Open interest caps shrink with it.`, who: "Dev checks recent trader payouts; the owner decides on adding liquidity." }, "back above the floor");
  if (reserve) await al.set(reserve.usdc < reserve.min, { name: "insurance-low", level: "warn", what: `The operations and insurance reserve holds ${Math.round(reserve.usdc).toLocaleString("en-US")} USDC, under ${reserve.min.toLocaleString("en-US")}.`, who: "The owner decides on topping it up." }, "back above the floor");
}

/** a club on HOLD on chain: trading on it is paused (the contracts have no global pause) */
export async function checkHolds(al: Alerter, held: string[]) {
  await syncPrefix(al, "club-held-", held.map((c) => ({ name: `club-held-${c}`, level: "warn" as const, what: `${c} is on HOLD on chain: opening and closing on it are paused until the hold lifts. Holds are set when result sources disagree.`, who: "Dev checks the result sources for its last fixture." })), "the hold lifted");
}

/** the chain RPC down for 5 minutes; while it is open (and 5 minutes after) 🟡 alerts are held back */
export class RpcWatch {
  private firstFail?: number;
  async check(al: Alerter, ok: boolean, now: number, error?: string) {
    if (ok) this.firstFail = undefined;
    else this.firstFail ??= now;
    const down = this.firstFail !== undefined && now - this.firstFail >= LIMITS.rpcDownMs;
    await al.set(down, { name: "rpc-down", level: "warn", what: `The chain RPC has failed for ${this.firstFail ? Math.round((now - this.firstFail) / 60_000) : 0} minutes (${error ?? "no answer"}). Prices, locks and keepers wait for it.`, who: "Dev checks the RPC provider." }, "the RPC answers again");
  }
}

/** API side: the worker's heartbeat in Redis (the worker cannot report its own death) */
export async function checkWorkerBeat(al: Alerter, beatMs: number | undefined, now: number) {
  const mins = beatMs ? Math.round((now - beatMs) / 60_000) : undefined;
  await al.set(beatMs !== undefined && now - beatMs > LIMITS.workerBeatMaxMs, { name: "worker-down", level: "act", what: `The worker has not written its heartbeat for ${mins} minutes. Prices, match locks, liquidations and payouts are not running.`, who: "Dev restarts the worker (keystore passwords at its prompts)." }, "the worker is back");
}

/** worker side: the API's /health */
export async function checkApi(al: Alerter, ok: boolean) {
  const down = al.streak("api-health", !ok, 3);
  await al.set(down, { name: "api-down", level: "act", what: "The API has not answered /health for 3 minutes. The web app cannot load markets or build orders.", who: "Dev checks the API window and restarts it." }, "the API answers again");
}

/** API 5xx answers: raise at 5 in 5 minutes, clear under 2 */
export class ApiErrors {
  private at: number[] = [];
  private last = "";
  record(now: number, path: string) {
    this.at.push(now);
    this.last = path;
  }
  async check(al: Alerter, now: number) {
    this.at = this.at.filter((t) => now - t < LIMITS.apiErrorsWindowMs);
    const n = this.at.length;
    const open = "api-errors" in (await al.open());
    if (!open && n >= LIMITS.apiErrorsRaise) await al.raise({ name: "api-errors", level: "warn", what: `The API answered ${n} requests with a server error in 5 minutes (last: ${this.last}).`, who: "Dev checks the API log." });
    else if (open && n < LIMITS.apiErrorsClear) await al.clear("api-errors", "errors stopped");
  }
}

/** BullMQ jobs failing in a row (single failures retry by themselves) */
export async function checkJob(al: Alerter, job: string, failed: boolean, error?: string) {
  await al.set(al.streak(`job:${job}`, failed, 3), { name: `job-failing-${job.replace(/:/g, "-")}`, level: "warn", what: `The worker job ${job} failed 3 times in a row: ${error ?? "error"}.`, who: "Dev checks the worker log." }, "it passes again");
}

/** HIP-3 oracle pushes (docs/HIP3.md): one alert per dex whose setOracle keeps failing */
export async function checkHip3Push(al: Alerter, results: { dex: string; ok: boolean; error?: string }[]) {
  for (const r of results) {
    if (r.ok) {
      al.streak(`hip3:${r.dex}`, false);
      await al.clear(`hip3-push-failing-${r.dex}`, "pushed");
    } else if (al.streak(`hip3:${r.dex}`, true, LIMITS.hip3PushFailsInRow))
      await al.raise({
        name: `hip3-push-failing-${r.dex}`,
        level: "act",
        what: `Flagship prices on Hyperliquid dex ${r.dex} failed to push ${LIMITS.hip3PushFailsInRow} times in a row (${r.error ?? "unknown error"}). Its marks fall back to the book after 10 s.`,
        who: "Dev checks the worker log and the oracle updater wallet.",
      });
  }
}

/** the builder code stops working under 100 USDC perps account value (Hyperliquid builder codes) */
export async function checkHip3Builder(al: Alerter, accountValueUsdc: number, address: string) {
  await al.set(accountValueUsdc < LIMITS.hip3BuilderMinUsdc, { name: "hip3-builder-low", level: "act", what: `The builder address ${address} holds ${accountValueUsdc.toFixed(2)} USDC on Hyperliquid perps; the builder code needs at least ${LIMITS.hip3BuilderMinUsdc}. Flagship orders with it are refused.`, who: "Owner tops up the builder address." }, "topped up");
}

/** the daily FeeRouter.distribute() call (Overview "Token: Fee routing", N-077) */
export async function checkFeeRouting(al: Alerter, ok: boolean, error?: string) {
  if (ok) {
    al.streak("fee-routing", false);
    return void (await al.clear("fee-routing-failing", "sent"));
  }
  if (al.streak("fee-routing", true, LIMITS.keeperFailsInRow))
    await al.raise({ name: "fee-routing-failing", level: "act", what: `The daily fee split (FeeRouter.distribute) failed ${LIMITS.keeperFailsInRow} times in a row (${error ?? "unknown error"}). Fees stay in the FeeRouter until it is sent.`, who: "Dev checks the worker log and the window keeper wallet's gas." });
}

