import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";

const migration = await readFile(new URL("./order-status.sql", import.meta.url), "utf8");
const supported = ["pending", "confirmed", "shipped", "delivered", "cancelled"];

// A dedicated session and temporary table exercise real PostgreSQL without
// touching app rows, sequences, or constraints. Missing DB access fails loudly.
describe("order status database protection", () => {
  let client;
  before(async () => {
    assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for database tests");
    client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
  });
  beforeEach(async () => {
    await client.query("BEGIN");
    await client.query(`
      CREATE TEMP TABLE orders (
        id integer PRIMARY KEY, status text NOT NULL DEFAULT 'pending',
        total_amount numeric(10,2), notes text, created_at timestamp DEFAULT now()
      ) ON COMMIT DROP
    `);
  });
  after(async () => { await client?.end(); });
  const apply = () => client.query(migration);
  const rows = async () => (await client.query("SELECT * FROM pg_temp.orders ORDER BY id")).rows;
  const rejectsWrite = async (query, params, code = "23514") => {
    await client.query("SAVEPOINT rejected_write");
    await assert.rejects(client.query(query, params), { code });
    await client.query("ROLLBACK TO SAVEPOINT rejected_write");
  };

  // Every test, including assertion failures, leaves the connection usable.
  // node:test runs this suite's tests sequentially.
  it("matches the five-state fulfillment contract and Drizzle constraint", async (t) => {
    t.after(() => client.query("ROLLBACK"));
    const spec = await readFile(new URL("../../api-spec/openapi.yaml", import.meta.url), "utf8");
    const schema = await readFile(new URL("../src/schema/orders.ts", import.meta.url), "utf8");
    assert.deepEqual(spec.match(/FulfillmentStatus:\s+type: string\s+enum: \[([^\]]+)\]/)[1].split(", "), supported);
    const predicate = "IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')";
    assert.ok(schema.includes('check("orders_status_supported"'));
    assert.ok(schema.includes(predicate));
    assert.ok(migration.includes(`CHECK (status ${predicate})`));
  });

  it("preserves every supported order unchanged and can run twice", async (t) => {
    t.after(() => client.query("ROLLBACK"));
    for (const [i, status] of supported.entries()) {
      await client.query("INSERT INTO orders(id, status, total_amount, notes) VALUES ($1, $2, 12.34, 'retain')", [i, status]);
    }
    const before = await rows();
    await apply();
    await apply();
    assert.deepEqual(await rows(), before);
    assert.equal((await client.query("SELECT convalidated FROM pg_constraint WHERE conrelid = 'pg_temp.orders'::regclass AND conname = 'orders_status_supported'")).rows[0].convalidated, true);
  });

  it("rejects unsupported direct inserts and updates, retaining default pending", async (t) => {
    t.after(() => client.query("ROLLBACK"));
    await apply();
    await client.query("INSERT INTO orders(id) VALUES (1)");
    for (const status of ["unknown", "", "Pending", "pending ", "completed"]) {
      await rejectsWrite("INSERT INTO orders(id, status) VALUES (2, $1)", [status]);
      await rejectsWrite("UPDATE orders SET status = $1 WHERE id = 1", [status]);
    }
    await rejectsWrite("INSERT INTO orders(id, status) VALUES (2, NULL)", [], "23502");
    for (const status of supported) {
      await client.query("UPDATE orders SET status = $1 WHERE id = 1", [status]);
    }
    await client.query("INSERT INTO orders(id) VALUES (3)");
    assert.equal((await rows())[1].status, "pending");
  });

  it("stops on legacy values with counts and IDs, never rewriting history", async (t) => {
    t.after(() => client.query("ROLLBACK"));
    await client.query("INSERT INTO orders(id, status, notes) VALUES (1, 'pending', 'keep'), (2, 'legacy', 'evidence'), (3, 'legacy', 'evidence'), (4, 'PENDING', 'evidence')");
    const before = await rows();
    await client.query("SAVEPOINT preflight");
    await assert.rejects(apply(), (error) => {
      assert.match(error.message, /unsupported legacy statuses/);
      const report = JSON.parse(error.detail);
      assert.deepEqual(report.find(row => row.status === "legacy"), { status: "legacy", count: 2, sampleOrderIds: [2, 3] });
      assert.ok(report.some(row => row.status === "PENDING"));
      assert.match(error.hint, /Never infer replacements/);
      return true;
    });
    await client.query("ROLLBACK TO SAVEPOINT preflight");
    assert.deepEqual(await rows(), before);
    assert.equal((await client.query("SELECT count(*) FROM pg_constraint WHERE conrelid = 'pg_temp.orders'::regclass AND conname = 'orders_status_supported'")).rows[0].count, "0");
  });

  it("installs protection on an empty table", async (t) => {
    t.after(() => client.query("ROLLBACK"));
    await apply();
    assert.deepEqual(await rows(), []);
    await rejectsWrite("INSERT INTO orders(id, status) VALUES (1, 'unsupported')", []);
  });
});
