import type { KV } from "../infra/kv.ts";
import { alertMessage, clearedMessage, type AlertText } from "./format.ts";
import { redact, TelegramClient } from "./telegram.ts";

/**
 * Error and risk alerts to the alert group (playbook 06b; the list: docs/alerts.md).
 * - One post when an alert starts and one when it ends (🟢 CLEARED), also across restarts: the open
 *   alerts are kept in Redis, and the state is saved before the post is queued.
 * - A 🔴 alert repeats every 30 minutes while open ("Still open after Xm.").
 * - Every post goes through an outbox in Redis: a failed post stays queued and is sent again on the
 *   next flush (every 10 s), never dropped. At most 18 posts a minute leave per process.
 * - RPC quiet period: while rpc-down is open and for 5 minutes after, 🟡 alerts are held back (not
 *   opened); they are raised by the next check if still true. 🔴 alerts are never held back.
 * - An event (something that happened once, keyed) posts once.
 * Alerts go to the alert group only (ALERT_CHAT_ID); nothing automated goes to the staff group.
 */
export const OPEN_KEY = "clubora:alerts:open";
export const OUTBOX_KEY = (source: string) => `clubora:alerts:outbox:${source}`;
export const EVENT_KEY = (key: string) => `clubora:alerts:event:${key}`;
export const RPC_CLEARED_KEY = "clubora:alerts:rpc-cleared-at";
export const REPEAT_ACT_MS = 30 * 60_000;
export const RPC_QUIET_MS = 5 * 60_000;
export const POSTS_PER_MINUTE = 18;
export const RPC_DOWN = "rpc-down";

interface Open {
  level: AlertText["level"];
  since: number;
  lastPost: number;
  alert: AlertText;
}

export class Alerter {
  private sentAt: number[] = [];
  private streaks = new Map<string, number>();
  private seq = 0;

  constructor(
    private d: {
      kv: KV;
      chainId: number;
      /** which process queues (worker, api): each flushes its own outbox */
      source: string;
      /** posts one message to the alert group; absent: log only (no token set) */
      send?: (text: string) => Promise<void>;
      now?: () => number;
      log?: (m: string) => void;
    },
  ) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private log(m: string) {
    (this.d.log ?? ((x: string) => console.error(x)))(m);
  }

  get enabled() {
    return !!this.d.send;
  }

  async open(): Promise<Record<string, Open>> {
    const h = await this.d.kv.hgetall(OPEN_KEY);
    return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, JSON.parse(v) as Open]));
  }

  private async quiet(): Promise<boolean> {
    try {
      if (await this.d.kv.hgetall(OPEN_KEY).then((h) => RPC_DOWN in h)) return true;
      const at = Number((await this.d.kv.get(RPC_CLEARED_KEY)) ?? 0);
      return this.now() - at < RPC_QUIET_MS;
    } catch {
      return false; // Redis unreadable: nothing is held back
    }
  }

  private async queue(text: string) {
    // time, then this process's sequence: posts queued in the same millisecond keep their order
    const id = `${String(this.now()).padStart(15, "0")}-${String(this.seq++).padStart(9, "0")}`;
    await this.d.kv.hset(OUTBOX_KEY(this.d.source), id, text);
  }

  /** opens the alert (one post), or repeats an open 🔴 one every 30 minutes */
  async raise(a: AlertText): Promise<"posted" | "repeated" | "open" | "held"> {
    const cur = (await this.open())[a.name];
    const t = this.now();
    if (cur) {
      if (cur.level === "act" && t - cur.lastPost >= REPEAT_ACT_MS) {
        await this.d.kv.hset(OPEN_KEY, a.name, JSON.stringify({ ...cur, lastPost: t, alert: a }));
        await this.queue(alertMessage(a, this.d.chainId, Math.round((t - cur.since) / 60_000)));
        return "repeated";
      }
      return "open";
    }
    if (a.level !== "act" && a.name !== RPC_DOWN && (await this.quiet())) return "held";
    await this.d.kv.hset(OPEN_KEY, a.name, JSON.stringify({ level: a.level, since: t, lastPost: t, alert: a } satisfies Open));
    await this.queue(alertMessage(a, this.d.chainId));
    this.log(`[alerts] raised ${a.name}`);
    return "posted";
  }

  /** closes an open alert (one 🟢 CLEARED post); nothing for an alert that is not open */
  async clear(name: string, reason?: string): Promise<boolean> {
    if (!((await this.open())[name])) return false;
    await this.d.kv.hdel(OPEN_KEY, name);
    if (name === RPC_DOWN) await this.d.kv.set(RPC_CLEARED_KEY, String(this.now()));
    await this.queue(clearedMessage(name, this.d.chainId, reason));
    this.log(`[alerts] cleared ${name}`);
    return true;
  }

  /** raise or clear from one check */
  async set(on: boolean, a: AlertText, reason?: string) {
    return on ? this.raise(a) : this.clear(a.name, reason);
  }

  /** something that happened once (keyed, e.g. by tx): posted once, remembered 30 days */
  async event(key: string, a: AlertText): Promise<boolean> {
    if (await this.d.kv.get(EVENT_KEY(key))) return false;
    await this.d.kv.set(EVENT_KEY(key), "1", 30 * 86_400);
    await this.queue(alertMessage(a, this.d.chainId));
    return true;
  }

  /** counts consecutive failures of one thing; true once it has failed `n` times in a row */
  streak(key: string, failed: boolean, n = 3): boolean {
    const v = failed ? (this.streaks.get(key) ?? 0) + 1 : 0;
    this.streaks.set(key, v);
    return v >= n;
  }

  /** sends this process's queued posts in order; a failed one stays queued (and later ones wait) */
  async flush(): Promise<{ sent: number; left: number }> {
    const box = await this.d.kv.hgetall(OUTBOX_KEY(this.d.source));
    const ids = Object.keys(box).sort();
    if (!this.d.send) {
      for (const id of ids) {
        this.log(`[alerts] (no alert bot set) ${box[id]!.split("\n")[0]}`);
        await this.d.kv.hdel(OUTBOX_KEY(this.d.source), id);
      }
      return { sent: 0, left: 0 };
    }
    let sent = 0;
    for (const id of ids) {
      const t = this.now();
      this.sentAt = this.sentAt.filter((x) => t - x < 60_000);
      if (this.sentAt.length >= POSTS_PER_MINUTE) break;
      try {
        await this.d.send(box[id]!);
      } catch (e) {
        this.log(`[alerts] post failed, sent again next run: ${redact((e as Error).message)}`);
        break;
      }
      this.sentAt.push(t);
      await this.d.kv.hdel(OUTBOX_KEY(this.d.source), id);
      sent++;
    }
    return { sent, left: ids.length - sent };
  }
}

/**
 * The alerter from the settings: ALERT_BOT_TOKEN and ALERT_CHAT_ID (the alert group "Alert Test").
 * Refuses to post (log only) if the alert group is the staff group (STAFF_CHAT_ID) or a setting is
 * missing; the reason is logged once, the process carries on.
 */
export function alerterFromEnv(kv: KV, chainId: number, source: string, env: Record<string, string | undefined> = process.env, fetcher?: typeof fetch): Alerter {
  const token = env.ALERT_BOT_TOKEN, chat = env.ALERT_CHAT_ID, staff = env.STAFF_CHAT_ID;
  let why = "";
  if (!token) why = "ALERT_BOT_TOKEN not set";
  else if (!chat) why = "ALERT_CHAT_ID not set";
  else if (staff && staff === chat) why = "ALERT_CHAT_ID equals STAFF_CHAT_ID (alerts never go to the staff group)";
  if (why) {
    console.error(`[alerts] not posting: ${why}; alerts go to the log only`);
    return new Alerter({ kv, chainId, source });
  }
  const tg = new TelegramClient(token!, { fetcher });
  return new Alerter({ kv, chainId, source, send: async (text) => void (await tg.call("sendMessage", { chat_id: chat, text, disable_web_page_preview: true })) });
}
