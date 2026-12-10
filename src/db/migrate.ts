import { migrate } from "drizzle-orm/postgres-js/migrator";
import { join } from "node:path";
import { connect } from "./client.ts";

export async function runMigrations(url?: string) {
  const { sql, db } = connect(url);
  try {
    await migrate(db, { migrationsFolder: join(import.meta.dir, "migrations") });
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await runMigrations();
