/**
 * Alert bot setup (docs/alerts.md, playbook 06 §9 and 06b §7). The token is typed by the owner at a
 * hidden prompt and written to .env only; it is never printed, logged or sent anywhere but Telegram.
 *   bun scripts/alert-setup.ts token     hidden prompt → ALERT_BOT_TOKEN in .env, then getMe (prints the bot's name)
 *   bun --env-file=.env scripts/alert-setup.ts chats   getUpdates → the groups the bot can see (title, id, type);
 *                                         with --save "<alert title>" "<staff title>" writes ALERT_CHAT_ID and STAFF_CHAT_ID
 *   bun --env-file=.env scripts/alert-setup.ts check   getChat on both groups (reads only, posts nothing)
 *   bun --env-file=.env --env-file=.env.46630 scripts/alert-setup.ts test   one test alert to the alert group only
 */
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { readHidden } from "../src/keys/keystore.ts";
import { TelegramClient } from "../src/alerts/telegram.ts";
import { chainLabel } from "../src/alerts/format.ts";

const ENV = ".env";

/** sets KEY=value in .env (replacing an existing line), mode 600; the value is never printed */
export function setEnv(text: string, key: string, value: string): string {
  if (!/^[A-Z_]+$/.test(key) || /[\r\n]/.test(value)) throw new Error("bad setting");
  const lines = text.split("\n").filter((l) => !l.startsWith(`${key}=`));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return [...lines, `${key}=${value}`, ""].join("\n");
}
const save = (key: string, value: string) => {
  writeFileSync(ENV, setEnv(readFileSync(ENV, "utf8"), key, value));
  chmodSync(ENV, 0o600);
};

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "token") {
    const t = (await readHidden("Alert bot token (hidden, from BotFather): ")).trim();
    if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(t)) throw new Error("that does not look like a bot token; nothing saved");
    const me = await new TelegramClient(t).call<{ username: string; first_name: string }>("getMe", {});
    save("ALERT_BOT_TOKEN", t);
    console.log(`saved ALERT_BOT_TOKEN to ~/clubora/.env (bot: ${me.first_name} @${me.username})`);
  } else {
    const token = process.env.ALERT_BOT_TOKEN;
    if (!token) throw new Error("ALERT_BOT_TOKEN is not set: run `bun scripts/alert-setup.ts token` first");
    const tg = new TelegramClient(token);
    if (cmd === "chats") {
      const ups = await tg.call<{ message?: { chat: Chat }; my_chat_member?: { chat: Chat }; channel_post?: { chat: Chat } }[]>("getUpdates", { allowed_updates: ["message", "my_chat_member"] });
      const chats = new Map<string, Chat>();
      for (const u of ups) for (const c of [u.message?.chat, u.my_chat_member?.chat, u.channel_post?.chat]) if (c && c.type !== "private") chats.set(String(c.id), c);
      for (const c of chats.values()) console.log(`${c.id}\t${c.type}\t${c.title ?? ""}`);
      if (!chats.size) console.log("no groups in the bot's recent updates");
      const i = process.argv.indexOf("--save");
      if (i > 0) {
        const pick = (title: string) => [...chats.values()].find((c) => c.title === title);
        const a = pick(process.argv[i + 1]!), s = pick(process.argv[i + 2]!);
        if (!a || !s) throw new Error("a group was not found by its title; nothing saved");
        if (String(a.id) === String(s.id)) throw new Error("the alert group and the staff group are the same chat; nothing saved");
        save("ALERT_CHAT_ID", String(a.id));
        save("STAFF_CHAT_ID", String(s.id));
        console.log(`saved ALERT_CHAT_ID (${a.title}) and STAFF_CHAT_ID (${s.title}) to .env`);
      }
    } else if (cmd === "check") {
      for (const k of ["ALERT_CHAT_ID", "STAFF_CHAT_ID"]) {
        const id = process.env[k];
        if (!id) { console.log(`${k}: not set`); continue; }
        const c = await tg.call<Chat>("getChat", { chat_id: id });
        const me = await tg.call<{ id: number }>("getMe", {});
        const m = await tg.call<{ status: string; can_post_messages?: boolean }>("getChatMember", { chat_id: id, user_id: me.id });
        console.log(`${k}: "${c.title}" (${c.type}) reachable, bot is ${m.status}`);
      }
    } else if (cmd === "test") {
      const id = process.env.ALERT_CHAT_ID;
      if (!id) throw new Error("ALERT_CHAT_ID is not set");
      if (id === process.env.STAFF_CHAT_ID) throw new Error("ALERT_CHAT_ID equals STAFF_CHAT_ID: refused");
      const label = chainLabel(Number(process.env.ELYSIUM_CHAIN_ID ?? 0));
      const r = await tg.call<{ message_id: number }>("sendMessage", { chat_id: id, text: `CLUBORA alert bot connected · ${label.split(" ")[0]}\n\nAlerts for Clubora (${label}) come to this group: errors and risk alarms only.`, disable_web_page_preview: true });
      console.log(`test alert sent to the alert group (message ${r.message_id})`);
    } else {
      console.log("usage: bun scripts/alert-setup.ts token | chats [--save <alert title> <staff title>] | check | test");
    }
  }
}

interface Chat { id: number; type: string; title?: string }
