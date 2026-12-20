import { parseAbi, type Address, type PublicClient } from "viem";
import type { KV } from "../infra/kv.ts";
import { K } from "../indexer/elysium.ts";

/**
 * Fan leagues for the API (O "Fan leagues": private leagues for stakers, ranked by season PnL).
 * Membership from the FanLeagues contract; the ranking from indexed season PnL (Tier 2) (N-076).
 */
export const fanLeaguesAbi = parseAbi([
  "function leagueCount() view returns (uint256)",
  "function leagues(uint256) view returns (address creator, string name, bytes32 season, address inviteSigner, uint32 members)",
  "event Joined(uint256 indexed id, address indexed member)",
  "event Left(uint256 indexed id, address indexed member)",
]);

export async function rankMembers(kv: KV, season: string, members: string[]) {
  const pnl = new Map((await kv.zrevrange(K.pnl(season), 0, -1)).map(([w, v]) => [w.toLowerCase(), v]));
  return members
    .map((m) => ({ wallet: m.toLowerCase(), pnl: pnl.get(m.toLowerCase()) ?? 0 }))
    .sort((a, b) => b.pnl - a.pnl || (a.wallet < b.wallet ? -1 : 1))
    .map((r, i) => ({ rank: i + 1, ...r }));
}

export function leaguesReader(client: PublicClient, address: Address, kv: KV) {
  const membersOf = async (id: bigint) => {
    const logs = await client.getLogs({ address, events: fanLeaguesAbi.filter((x) => x.type === "event"), fromBlock: 0n, args: { id } as never });
    const set = new Set<string>();
    for (const l of logs as { eventName: string; args: { member: string } }[]) l.eventName === "Joined" ? set.add(l.args.member) : set.delete(l.args.member);
    return [...set];
  };
  const seasonText = (b: string) => Buffer.from(b.slice(2), "hex").toString("utf8").replace(/\0+$/, "");
  return {
    async list() {
      const n = (await client.readContract({ address, abi: fanLeaguesAbi, functionName: "leagueCount" })) as bigint;
      const out = [];
      for (let i = 0n; i < n; i++) {
        const [creator, name, season, , members] = (await client.readContract({ address, abi: fanLeaguesAbi, functionName: "leagues", args: [i] })) as [string, string, string, string, number];
        out.push({ id: String(i), creator, name, season: seasonText(season), members });
      }
      return out;
    },
    async get(id: string) {
      const [creator, name, season, , members] = (await client.readContract({ address, abi: fanLeaguesAbi, functionName: "leagues", args: [BigInt(id)] })) as [string, string, string, string, number];
      const s = seasonText(season);
      return { id, creator, name, season: s, members, ranking: await rankMembers(kv, s, await membersOf(BigInt(id))) };
    },
  };
}
