import pg from "pg";
import { readFile } from "node:fs/promises";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
const url = new URL(process.env.DATABASE_URL);
if (process.env.NODE_ENV === "production") url.searchParams.set("sslmode", "verify-full");
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query(await readFile(new URL("./order-ownership-recovery.sql", import.meta.url), "utf8"));
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
