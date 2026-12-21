import { describe, expect, test } from "bun:test";
import { MemoryKV } from "../src/infra/kv.ts";
import { Alerter, alerterFromEnv, OUTBOX_KEY, POSTS_PER_MINUTE, REPEAT_ACT_MS, RPC_QUIET_MS } from "../src/alerts/alerter.ts";
import { alertMessage, clearedMessage, hideAddresses } from "../src/alerts/format.ts";
import { redact, TelegramClient } from "../src/alerts/telegram.ts";
import { ApiErrors, checkMissingResults, checkGas, checkKeeper, checkLocks, checkLoops, checkOracleSenders, checkPosts, checkTimelockSchedules, checkSignerB, checkWorkerBeat, LIMITS, RpcWatch } from "../src/alerts/checks.ts";
import { setEnv } from "../scripts/alert-setup.ts";

const CHAIN = 46630;
const FAKE_TOKEN = "123456789:" + "A".repeat(35);

function setup(kv = new MemoryKV(), clock = { t: 1_800_000_000_000 }) {
  const posts: string[] = [];
  let failNext = 0;
  const al = new Alerter({
    kv,
    chainId: CHAIN,
    source: "worker",
    now: () => clock.t,
    log: () => {},
    send: async (text) => {
      if (failNext-- > 0) throw new Error("Telegram sendMessage: 502 Bad Gateway");
      posts.push(text);
    },
  });
  return { kv, al, posts, clock, failNext: (n: number) => (failNext = n), flush: () => al.flush() };
}
const warn = { name: "pool-low", level: "warn" as const, what: "The pool is low.", who: "Dev checks." };
const act = { name: "signer-b-down", level: "act" as const, what: "Signer B is down.", who: "Dev checks." };

describe("alerts: one post per change (playbook 06b §2)", () => {
  test("raise once, repeats are silent, clear once; a clear for something never raised posts nothing", async () => {
    const t = setup();
    await t.al.raise(warn);
    await t.al.raise(warn);
    await t.al.clear("pool-low", "back above the floor");
    await t.al.clear("pool-low");
    await t.al.clear("never-raised");
    await t.flush();
    expect(t.posts.length).toBe(2);
    expect(t.posts[0]).toStartWith("🟡 ALERT · pool-low\nCLUBORA · TESTNET 46630\n\nWhat happened: The pool is low.\nWho acts: Dev checks.");
    expect(t.posts[1]).toBe("🟢 CLEARED · pool-low (back above the floor)\nCLUBORA · TESTNET 46630");
  });

  test("never twice across a restart: the open state lives in Redis", async () => {
    const kv = new MemoryKV();
    const a = setup(kv);
    await a.al.raise(warn);
    await a.flush();
    const b = setup(kv); // the restarted process
    await b.al.raise(warn);
    await b.flush();
    expect(a.posts.length + b.posts.length).toBe(1);
    await b.al.clear("pool-low");
    await b.flush();
    expect(b.posts[0]).toStartWith("🟢 CLEARED · pool-low");
  });

  test("a 🔴 alert repeats every 30 minutes with how long it has been open; a 🟡 one never repeats", async () => {
    const t = setup();
    await t.al.raise(act);
    await t.al.raise(warn);
    t.clock.t += REPEAT_ACT_MS - 1;
    await t.al.raise(act);
    await t.al.raise(warn);
    t.clock.t += 1;
    await t.al.raise(act);
    await t.al.raise(warn);
    await t.flush();
    expect(t.posts.map((p) => p.split("\n")[0])).toEqual(["🔴 ALERT · signer-b-down", "🟡 ALERT · pool-low", "🔴 ALERT · signer-b-down"]);
    expect(t.posts[2]).toContain("Still open after 30m.");
  });

  test("an event posts once", async () => {
    const t = setup();
    expect(await t.al.event("x:0xabc", warn)).toBe(true);
    expect(await t.al.event("x:0xabc", warn)).toBe(false);
    await t.flush();
    expect(t.posts.length).toBe(1);
  });
});

describe("alerts: delivery", () => {
  test("a failed post stays queued and goes out on the next flush, in order", async () => {
    const t = setup();
    await t.al.raise(warn);
    await t.al.raise(act);
    t.failNext(1);
    expect(await t.flush()).toEqual({ sent: 0, left: 2 });
    expect(await t.flush()).toEqual({ sent: 2, left: 0 });
    expect(t.posts.map((p) => p.split("\n")[0])).toEqual(["🟡 ALERT · pool-low", "🔴 ALERT · signer-b-down"]);
  });

  test(`at most ${POSTS_PER_MINUTE} posts a minute; the rest wait`, async () => {
    const t = setup();
    for (let i = 0; i < 25; i++) await t.al.raise({ ...warn, name: `a-${i}` });
    expect((await t.flush()).sent).toBe(POSTS_PER_MINUTE);
    t.clock.t += 60_000;
    expect((await t.flush()).sent).toBe(25 - POSTS_PER_MINUTE);
  });

  test("Telegram 429: waits retry_after and tries again; errors never carry the token", async () => {
    let n = 0;
    const waits: number[] = [];
    const fetcher = (async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 3 } }), { status: 429 });
      if (n === 2) return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
      return new Response(JSON.stringify({ ok: false, description: `Unauthorized ${FAKE_TOKEN}` }), { status: 401 });
    }) as unknown as typeof fetch;
    const tg = new TelegramClient(FAKE_TOKEN, { fetcher, sleep: async (ms) => void waits.push(ms) });
    expect(await tg.call<{ message_id: number }>("sendMessage", {})).toEqual({ message_id: 7 });
    expect(waits).toEqual([4000]);
    const err = await tg.call("sendMessage", {}).catch((e) => (e as Error).message);
    expect(err).not.toContain(FAKE_TOKEN);
    expect(err).toContain("401");
  });

  test("refuses to post when the alert group is the staff group, or a setting is missing (log only)", () => {
    const kv = new MemoryKV();
    expect(alerterFromEnv(kv, CHAIN, "t", { ALERT_BOT_TOKEN: FAKE_TOKEN, ALERT_CHAT_ID: "-100", STAFF_CHAT_ID: "-100" }).enabled).toBe(false);
    expect(alerterFromEnv(kv, CHAIN, "t", { ALERT_BOT_TOKEN: FAKE_TOKEN }).enabled).toBe(false);
    expect(alerterFromEnv(kv, CHAIN, "t", {}).enabled).toBe(false);
    expect(alerterFromEnv(kv, CHAIN, "t", { ALERT_BOT_TOKEN: FAKE_TOKEN, ALERT_CHAT_ID: "-100", STAFF_CHAT_ID: "-200" }).enabled).toBe(true);
  });

  test("log-only mode empties the outbox without sending", async () => {
    const kv = new MemoryKV();
    const al = new Alerter({ kv, chainId: CHAIN, source: "w", log: () => {} });
    await al.raise(warn);
    await al.flush();
    expect(await kv.hgetall(OUTBOX_KEY("w"))).toEqual({});
  });
});

describe("alerts: RPC quiet period", () => {
  test("while rpc-down is open and 5 minutes after, 🟡 alerts are held back; 🔴 never", async () => {
    const t = setup();
    await t.al.raise({ name: "rpc-down", level: "warn", what: "RPC down." });
    expect(await t.al.raise(warn)).toBe("held");
    expect(await t.al.raise(act)).toBe("posted");
    await t.al.clear("rpc-down");
    t.clock.t += RPC_QUIET_MS - 1;
    expect(await t.al.raise(warn)).toBe("held");
    t.clock.t += 1;
    expect(await t.al.raise(warn)).toBe("posted");
  });

  test("RpcWatch raises after 5 minutes of failures and clears when it answers", async () => {
    const t = setup();
    const w = new RpcWatch();
    await w.check(t.al, false, 0, "fetch failed");
    await w.check(t.al, false, LIMITS.rpcDownMs - 1);
    expect(Object.keys(await t.al.open())).toEqual([]);
    await w.check(t.al, false, LIMITS.rpcDownMs);
    expect(Object.keys(await t.al.open())).toEqual(["rpc-down"]);
    await w.check(t.al, true, LIMITS.rpcDownMs + 60_000);
    expect(Object.keys(await t.al.open())).toEqual([]);
  });
});

describe("alerts: privacy", () => {
  test("no full addresses except the wallet to top up; raw errors redacted", async () => {
    const a = "0x" + "ab".repeat(20);
    const b = "0x" + "cd".repeat(20);
    expect(hideAddresses(`from ${a} to ${b}`, [b])).toBe(`from 0xabab…abab to ${b}`);
    expect(redact(`POST https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage failed`)).not.toContain(FAKE_TOKEN);
    expect(redact("rpc https://rpc.example.com/v2/secretkey123?x=1 down")).toBe("rpc https://rpc.example.com/… down");
    const m = alertMessage({ name: "x", level: "warn", what: `wallet ${a} and https://node.example/key/abcdef0123456789abcdef0123456789abcdef0123` }, CHAIN);
    expect(m).not.toContain(a);
    expect(m).not.toContain("abcdef0123456789abcdef0123456789");
  });

  test("the tx link uses the chain's explorer; mainnet is labelled MAINNET", () => {
    const tx = "0x" + "12".repeat(32);
    expect(alertMessage({ name: "x", level: "act", what: "w", who: "Dev checks.", tx }, CHAIN)).toEndWith(`/tx/${tx}`);
    expect(clearedMessage("x", 99901)).toContain("CLUBORA · MAINNET 99901");
  });
});

describe("alerts: checks", () => {
  test("signer B: down after 3 failed checks; the tunnel case says so; clears when it answers", async () => {
    const t = setup();
    for (let i = 0; i < 2; i++) await checkSignerB(t.al, false, "Unable to connect. ECONNREFUSED");
    expect(await t.al.open()).toEqual({});
    await checkSignerB(t.al, false, "Unable to connect. ECONNREFUSED");
    await checkSignerB(t.al, true);
    await t.flush();
    expect(t.posts[0]).toContain("SSH tunnel");
    expect(t.posts[1]).toStartWith("🟢 CLEARED · signer-b-down (signer B answers again)");
  });

  test("price posts: signer B refusing is a 🔴 disagreement; a revert is a 🟡 failure; a capped move is raised and cleared", async () => {
    const t = setup();
    const errs = new Map([["fb:arsenal", "signer B refused: price differs from its own"], ["fb:chelsea", "post would revert: TooSoon()"]]);
    for (let i = 0; i < 3; i++) await checkPosts(t.al, ["fb:arsenal", "fb:chelsea"], [], errs, new Map([["nba:lakers", { want: 140, posted: 115 }]]));
    expect(Object.keys(await t.al.open()).sort()).toEqual(["price-move-capped-nba:lakers", "price-post-failing-fb:chelsea", "signer-disagree-fb:arsenal"]);
    expect((await t.al.open())["signer-disagree-fb:arsenal"]!.level).toBe("act");
    expect((await t.al.open())["price-post-failing-fb:chelsea"]!.alert.what).toContain("post interval limit");
    await checkPosts(t.al, [], ["fb:arsenal", "fb:chelsea"], new Map(), new Map());
    expect(await t.al.open()).toEqual({});
  });

  test("a signer disagreement is raised the first time (N-132)", async () => {
    const t = setup();
    await checkPosts(t.al, ["fb:arsenal"], [], new Map([["fb:arsenal", "signer B refused: price differs from its own"]]), new Map());
    expect(Object.keys(await t.al.open())).toEqual(["signer-disagree-fb:arsenal"]);
  });

  test("an oracle write sent by any wallet but the pusher is 🔴 and stays open for 24 hours (N-132)", async () => {
    const t = setup();
    const tx = `0x${"ab".repeat(32)}`;
    await checkOracleSenders(t.al, [{ tx, from: `0x${"99".repeat(20)}`, what: "price post", seenAt: 1_000 }], 2_000);
    const open = await t.al.open();
    expect(Object.keys(open)).toEqual(["oracle-post-unusual-abababab"]);
    expect(open["oracle-post-unusual-abababab"]!.level).toBe("act");
    expect(open["oracle-post-unusual-abababab"]!.alert.what).toContain("not by Clubora's pusher");
    await checkOracleSenders(t.al, [{ tx, from: `0x${"99".repeat(20)}`, what: "price post", seenAt: 1_000 }], 1_000 + 24 * 3600_000);
    expect(await t.al.open()).toEqual({});
  });

  test("a change scheduled on the timelock is 🔴 and stays open until its delay has passed (review L-27)", async () => {
    const t = setup();
    const s = { id: `0x${"cd".repeat(32)}`, target: `0x${"22".repeat(20)}`, selector: "0x3659cfe6", readyAt: 1_000 + 172_800, tx: `0x${"ef".repeat(32)}` };
    await checkTimelockSchedules(t.al, [s], 1_000);
    const open = await t.al.open();
    expect(Object.keys(open)).toEqual(["timelock-scheduled-cdcdcdcd"]);
    expect(open["timelock-scheduled-cdcdcdcd"]!.level).toBe("act");
    expect(open["timelock-scheduled-cdcdcdcd"]!.alert.what).toContain("0x3659cfe6");
    await checkTimelockSchedules(t.al, [s], 1_000 + 172_800);
    expect(await t.al.open()).toEqual({});
  });

  test("a match lock within 24 h of the 6-day cap is raised; released, it clears", async () => {
    const t = setup();
    const start = 1_000_000;
    await checkLocks(t.al, [{ clubId: "fb:alaves", start, end: start + LIMITS.lockCapS }], start + 4 * 86_400);
    expect(await t.al.open()).toEqual({});
    await checkLocks(t.al, [{ clubId: "fb:alaves", start, end: start + LIMITS.lockCapS }], start + 5 * 86_400 + 60);
    expect(Object.keys(await t.al.open())).toEqual(["lock-near-cap-fb:alaves"]);
    await checkLocks(t.al, [{ clubId: "fb:alaves", start: 0, end: 0 }], start + 5 * 86_400 + 120);
    expect(await t.al.open()).toEqual({});
  });

  test("keepers: a queued close or withdrawal failing 3 passes in a row is raised; liquidations are 🔴", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) {
      await checkKeeper(t.al, "close", ["8"], []);
      await checkKeeper(t.al, "withdrawal", ["0"], []);
      await checkKeeper(t.al, "liquidation", ["5"], []);
    }
    const open = await t.al.open();
    expect(Object.keys(open).sort()).toEqual(["close-not-settled-8", "liquidation-failing-5", "withdrawal-not-paid-0"]);
    expect(open["liquidation-failing-5"]!.level).toBe("act");
    await checkKeeper(t.al, "close", [], ["8"]);
    expect("close-not-settled-8" in (await t.al.open())).toBe(false);
  });

  test("low gas shows the wallet's full address so it can be topped up", async () => {
    const t = setup();
    const addr = "0x" + "9f".repeat(20);
    await checkGas(t.al, [{ role: "liquidator", address: addr, balance: 0.0004 }], 0.001, "ETH");
    await t.flush();
    expect(t.posts[0]).toContain(addr);
    expect(t.posts[0]).toContain("Top up the liquidator wallet.");
  });

  test("worker loops: stalled is 🔴, failing 5 passes is 🟡; both clear when it runs again", async () => {
    const t = setup();
    const now = 10_000_000;
    await checkLoops(t.al, new Map([["oracle-pusher-ely", { at: now - 130_000, every: 3_000, failsInRow: 0 }], ["window-keeper", { at: now, every: 10_000, failsInRow: 5, lastError: "boom" }], ["alert-watch", { at: 0, every: 1, failsInRow: 9 }]]), now);
    expect(Object.keys(await t.al.open()).sort()).toEqual(["pusher-stalled", "window-keeper-failing"]);
    await checkLoops(t.al, new Map([["oracle-pusher-ely", { at: now, every: 3_000, failsInRow: 0 }], ["window-keeper", { at: now, every: 10_000, failsInRow: 0 }]]), now);
    expect(await t.al.open()).toEqual({});
  });

  test("API: worker heartbeat older than 3 minutes is worker-down; no heartbeat yet raises nothing", async () => {
    const t = setup();
    await checkWorkerBeat(t.al, undefined, 1e9);
    expect(await t.al.open()).toEqual({});
    await checkWorkerBeat(t.al, 1e9 - LIMITS.workerBeatMaxMs - 1, 1e9);
    expect((await t.al.open())["worker-down"]!.level).toBe("act");
  });

  test("API errors: 5 server errors in 5 minutes raise, under 2 clear", async () => {
    const t = setup();
    const e = new ApiErrors();
    for (let i = 0; i < 5; i++) e.record(1000 + i, "/trpc/app.account");
    await e.check(t.al, 2000);
    expect("api-errors" in (await t.al.open())).toBe(true);
    await e.check(t.al, 1000 + LIMITS.apiErrorsWindowMs + 10);
    expect("api-errors" in (await t.al.open())).toBe(false);
  });
});

describe("alert setup", () => {
  test("setEnv replaces one setting, keeps the rest, refuses a value with a new line", () => {
    expect(setEnv("A=1\nALERT_CHAT_ID=-1\nB=2\n", "ALERT_CHAT_ID", "-1004")).toBe("A=1\nB=2\nALERT_CHAT_ID=-1004\n");
    expect(() => setEnv("", "X", "a\nB=1")).toThrow();
  });
});

describe("alerts: results that never arrived", () => {
  test("one alert for every missing result, the newest five named; cleared when none is missing", async () => {
    const t = setup();
    const missing = Array.from({ length: 7 }, (_, i) => ({ id: `ten:wta:2026-12-${String(9 + i).padStart(2, "0")}:a:b`, startTs: new Date(Date.UTC(2026, 11, 9 + i, 13)) })).reverse();
    await checkMissingResults(t.al, missing);
    await checkMissingResults(t.al, missing);
    await t.flush();
    expect(t.posts.length).toBe(1);
    expect(t.posts[0]).toContain("7 game(s)");
    expect(t.posts[0]).toContain("ten:wta:2026-12-15:a:b");
    expect(t.posts[0]).toContain("and 2 more");
    await checkMissingResults(t.al, []);
    await t.flush();
    expect(t.posts.length).toBe(2);
  });
});
