import pg from "pg";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
const url = new URL(process.env.DATABASE_URL);
if (process.env.NODE_ENV === "production") url.searchParams.set("sslmode", "verify-full");
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
let hasFarmers;
let hasOrders;
try {
  const result = await client.query("SELECT to_regclass('farmers') IS NOT NULL AS exists");
  hasFarmers = result.rows[0].exists;
  hasOrders = (await client.query("SELECT to_regclass('orders') IS NOT NULL AS exists")).rows[0].exists;
} finally {
  await client.end();
}

const cwd = fileURLToPath(new URL("..", import.meta.url));
const run = (script) => execFileSync("pnpm", ["run", script], {
  cwd,
  stdio: "inherit",
  env: process.env,
});

// Existing databases get the targeted additive migration first, avoiding a
// unique-constraint confirmation prompt during the non-interactive schema push.
// Empty databases must bootstrap all tables before that migration can run.
// Preflight statuses before any other schema changes on existing databases.
if (hasOrders) run("migrate:order-status");
if (hasFarmers) run("migrate:farmer-ownership");
if (hasOrders) run("migrate:order-ownership");
if (hasOrders) run("migrate:order-recovery");
run("push");
if (!hasOrders) run("migrate:order-status");
if (!hasFarmers) run("migrate:farmer-ownership");
if (!hasOrders) run("migrate:order-ownership");
if (!hasOrders) run("migrate:order-recovery");
