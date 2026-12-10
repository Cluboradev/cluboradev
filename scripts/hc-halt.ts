/**
 * halt-guard command (B§6): `bun scripts/hc-halt.ts <clubId> <dissolved|expelled>`.
 * Refuses any other reason. Sets the oracle to the last mark, halts trading on HyperCore and
 * records the halt so oracle-pusher-hc keeps the market at the last mark. Operator only.
 */
import { accountFor } from "../src/keys/keystore.ts";
import { loadConfig } from "../src/config/index.ts";
import { RedisKV } from "../src/infra/kv.ts";
import { connect } from "../src/db/client.ts";
import { ApiData } from "../src/api/data.ts";
import { HaltGuard } from "../src/oracle/hypercore.ts";
import { HyperliquidClient, Hip3Deployer } from "../src/hl/client.ts";
import { HALTS, assetsFromEnv } from "../src/services/hc.ts";

const [clubId, reason] = process.argv.slice(2);
if (!clubId || !reason) throw new Error("usage: hc-halt.ts <clubId> <dissolved|expelled>");
const cfg = loadConfig();
const asset = assetsFromEnv().get(clubId);
if (!asset) throw new Error(`${clubId} is not a Tier-1 asset`);
const { sql, db } = connect(cfg.DATABASE_URL);
const last = (await new ApiData(db, {} as never).lastPublished("hc")).get(clubId);
await sql.end();
if (last == null) throw new Error("no last mark recorded");
const account = await accountFor("HL_ORACLE_UPDATER");
if (!account) throw new Error("set HL_ORACLE_UPDATER_KEYSTORE in .env");
const guard = new HaltGuard(new Hip3Deployer(new HyperliquidClient(cfg.HL_API_URL, account), cfg.HL_DEX), cfg.DRY_RUN === "1");
const rec = await guard.halt(clubId, asset, reason, last);
const kv = RedisKV.connect(cfg.REDIS_URL);
await kv.hset(HALTS, clubId, JSON.stringify(rec));
await kv.r.quit();
console.log(rec);
