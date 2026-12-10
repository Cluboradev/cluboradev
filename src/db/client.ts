import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema.ts";

export function connect(url = process.env.DATABASE_URL ?? "postgres://localhost:5432/clubora") {
  const sql = postgres(url, { max: 5, onnotice: () => {} });
  return { sql, db: drizzle(sql, { schema }) };
}
export type Db = ReturnType<typeof connect>["db"];
