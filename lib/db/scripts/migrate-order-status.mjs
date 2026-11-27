import pg from "pg";
import { readFile } from "node:fs/promises";

// Managed production schema changes belong to Publish, never this dev helper.
if (process.env.NODE_ENV === "production") {
  throw new Error("Order status migration is development-only; managed production schema changes use Publish.");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query(await readFile(new URL("./order-status.sql", import.meta.url), "utf8"));
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  // pg errors retain the preflight detail (statuses/counts/IDs) and action hint.
  throw error;
} finally {
  await client.end();
}
