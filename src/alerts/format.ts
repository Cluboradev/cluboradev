import { NETWORKS } from "../config/networks.ts";
import { TEST_ONLY_NETWORKS } from "../config/test-networks.ts";
import { redact } from "./telegram.ts";

/**
 * The one look (playbook 06b §1, templates/alerts/alert-message.md), plain text, short lines:
 *
 *   🟡 ALERT · signer-b-down
 *   CLUBORA · TESTNET 46630
 *
 *   What happened: Signer B has not answered for 3 minutes. …
 *   Who acts: Dev checks the signer-b tmux on the server and the SSH tunnel.
 *   Tx: https://…/tx/0x…
 *
 * The chain line is the owner's choice for Clubora (2026-12-12; the playbook's default has none).
 * Known addresses become role names, others 0x1234…abcd; only a wallet to top up is shown in full.
 */
export type Level = "warn" | "act";

export function chainLabel(chainId: number): string {
  const n = NETWORKS[chainId];
  return n?.mainnet ? `MAINNET ${chainId}` : `TESTNET ${chainId}`;
}

export function explorerTx(chainId: number, tx?: string): string | undefined {
  if (!tx) return undefined;
  const base = process.env.ALERT_EXPLORER_URL || (TEST_ONLY_NETWORKS as Record<number, { explorer?: string }>)[chainId]?.explorer;
  return base ? `${base.replace(/\/$/, "")}/tx/${tx}` : `tx ${tx}`;
}

export const shortAddr = (a: string) => (/^0x[0-9a-fA-F]{40}$/.test(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** full addresses in free text become short ones, except those listed (a wallet to top up) */
export function hideAddresses(s: string, keep: string[] = []): string {
  const k = new Set(keep.map((x) => x.toLowerCase()));
  return s.replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (a) => (k.has(a.toLowerCase()) ? a : shortAddr(a)));
}

export interface AlertText {
  name: string;
  level: Level;
  /** one or two plain sentences */
  what: string;
  /** who acts and what to do; absent for an information post */
  who?: string;
  tx?: string;
  /** a full address allowed in the text (the wallet to top up) */
  keepAddress?: string;
}

export function alertMessage(a: AlertText, chainId: number, openMinutes?: number): string {
  const lines = [`${a.level === "act" ? "🔴" : "🟡"} ALERT · ${a.name}`, `CLUBORA · ${chainLabel(chainId)}`, "", `What happened: ${hideAddresses(redact(a.what), a.keepAddress ? [a.keepAddress] : [])}`];
  if (a.who) lines.push(`Who acts: ${a.who}`);
  if (openMinutes !== undefined) lines.push(`Still open after ${openMinutes}m.`);
  const link = explorerTx(chainId, a.tx);
  if (link) lines.push(`Tx: ${link}`);
  return lines.join("\n");
}

export function clearedMessage(name: string, chainId: number, reason?: string): string {
  return [`🟢 CLEARED · ${name}${reason ? ` (${redact(reason)})` : ""}`, `CLUBORA · ${chainLabel(chainId)}`].join("\n");
}
