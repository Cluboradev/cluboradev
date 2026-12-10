import { connect } from "../db/client.ts";
import { seedFootball, seedSport } from "./seed-db.ts";

/** Seeding replay into the B§9 tables: `bun src/history/cli.ts <fb|nfl|nba|ten|cri|all> --write` */
const arg = process.argv[2] ?? "all";
const write = process.argv.includes("--write");
const sports = arg === "all" ? (["fb", "nfl", "nba", "ten", "cri"] as const) : ([arg] as const);
if (!write) {
  console.log(`dry run: would seed ${sports.join(", ")} (add --write)`);
  process.exit(0);
}
const { sql, db } = connect();
for (const s of sports) console.log(s, s === "fb" ? await seedFootball(db) : await seedSport(db, s as "nfl" | "nba" | "ten" | "cri"));
await sql.end();
