/**
 * Telegram Bot API calls for the alert bot (playbook 06 §1, 06b §2). The token is only ever part of
 * the request URL; errors carry Telegram's status and description, passed through redact(), never
 * the URL. 429: waits retry_after (+1 s, at least 1 s, default 5 s) and tries again, up to 4 tries;
 * network errors back off 2 s, 4 s, 6 s. Calls time out after 15 s.
 */
export const TG_TIMEOUT_MS = 15_000;
export const TG_TRIES = 4;

/** removes anything that looks like a bot token, a URL with a key, or a long hex secret */
export function redact(s: string): string {
  return s
    .replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, "<token>")
    .replace(/https?:\/\/\S+/g, (u) => {
      try {
        const x = new URL(u);
        return `${x.protocol}//${x.host}${/api\.telegram\.org/.test(x.host) ? "/…" : x.pathname.length > 40 || x.search ? "/…" : x.pathname}`;
      } catch {
        return "<url>";
      }
    });
}

export class TelegramClient {
  constructor(
    private token: string,
    private opts: { fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>; base?: string } = {},
  ) {
    if (!token) throw new Error("no bot token");
  }

  async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const f = this.opts.fetcher ?? fetch;
    const sleep = this.opts.sleep ?? ((ms: number) => Bun.sleep(ms));
    const url = `${this.opts.base ?? "https://api.telegram.org"}/bot${this.token}/${method}`;
    let last = "";
    for (let i = 0; i < TG_TRIES; i++) {
      let res: Response;
      try {
        res = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(TG_TIMEOUT_MS) });
      } catch {
        last = `Telegram could not be reached (${method})`;
        await sleep(2_000 * (i + 1));
        continue;
      }
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
      if (j.ok) return j.result as T;
      if (res.status === 429) {
        await sleep(Math.max(1, (j.parameters?.retry_after ?? 4) + 1) * 1000);
        last = `Telegram ${method}: 429 too many requests`;
        continue;
      }
      throw new Error(redact(`Telegram ${method}: ${res.status} ${j.description ?? "error"}`));
    }
    throw new Error(redact(last));
  }
}
