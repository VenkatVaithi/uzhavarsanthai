import express from "express";
import request from "supertest";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ transaction: vi.fn(), select: vi.fn() }));
vi.mock("@workspace/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workspace/db")>(),
  db: { transaction: fixtures.transaction, select: fixtures.select },
}));
vi.mock("@clerk/express", () => ({
  getAuth: () => ({ userId: "operator-clerk" }),
  clerkClient: { users: { getUser: async () => ({ publicMetadata: { role: "admin" } }) } },
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.dbUser = {
      id: "operator-local", email: null, firstName: null, lastName: null,
      profileImageUrl: null, createdAt: new Date(), updatedAt: new Date(),
    };
    next();
  },
}));

import router from "./order-recovery";

const app = express();
app.use(express.json());
app.use("/api", router);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});
const input = {
  buyerUserId: "buyer-local", verificationMethod: "receipt_verified", evidenceReference: "support/case-123",
};

// TEMP tables are session-local, so concurrent recoveries need a disposable
// schema shared by two independent request connections and a lock coordinator.
describe.skipIf(!process.env.DATABASE_URL)("order recovery PostgreSQL concurrency", () => {
  const schema = `order_recovery_test_${randomUUID().replaceAll("-", "")}`;
  const connect = async () => {
    const { pool } = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    return pool.connect();
  };
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  let schemaCreated = false;
  let requestPids: number[];

  beforeAll(async () => {
    clients.push(await connect());
    await clients[0].query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    clients.push(await connect());
    clients.push(await connect());
    for (const client of clients) {
      // Deliberately omit public: incomplete fixtures must never reach app data.
      await client.query(`SET search_path TO "${schema}"`);
      await client.query("SET statement_timeout = '10s'");
      await client.query("SET lock_timeout = '5s'");
    }
    await clients[0].query(`
      CREATE TABLE "${schema}".users (
        id varchar PRIMARY KEY, email varchar, first_name varchar, last_name varchar,
        profile_image_url varchar, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE "${schema}".orders (
        id serial PRIMARY KEY, buyer_name text NOT NULL, buyer_email text NOT NULL,
        buyer_user_id varchar REFERENCES "${schema}".users(id) ON DELETE SET NULL,
        status text NOT NULL DEFAULT 'pending', total_amount numeric(10,2) NOT NULL,
        notes text, created_at timestamp NOT NULL DEFAULT now()
      );
    `);
    // Use the real migration, including the unique audit and foreign-key rules.
    await clients[0].query(await readFile(
      new URL("../../../../lib/db/scripts/order-ownership-recovery.sql", import.meta.url), "utf8",
    ));
    requestPids = await Promise.all(clients.slice(1).map(async client =>
      (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid));
    expect(new Set(requestPids).size).toBe(2);
  });

  afterAll(async () => {
    try {
      if (schemaCreated) await clients[0].query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      // Do not return custom search paths or failed transactions to the pool.
      for (const client of clients) client.release(true);
    }
  });

  beforeEach(async () => {
    await clients[0].query(`
      TRUNCATE "${schema}".order_ownership_recoveries, "${schema}".orders, "${schema}".users RESTART IDENTITY;
      INSERT INTO "${schema}".users(id) VALUES ('buyer-local'), ('other-buyer');
      INSERT INTO "${schema}".orders(id, buyer_name, buyer_email, total_amount)
        VALUES (42, 'Legacy Buyer', 'legacy-contact@example.test', 12.00);
    `);
    const databases = clients.slice(1).map(client => drizzle(client));
    let nextConnection = 0;
    // Each simultaneous HTTP request gets a different dedicated connection.
    fixtures.transaction.mockImplementation(callback =>
      databases[nextConnection++ % databases.length].transaction(callback));
  });

  it.each([
    { scenario: "different destinations", secondBuyer: "other-buyer" },
    { scenario: "same-destination replay", secondBuyer: "buyer-local" },
  ])("commits exactly one recovery for $scenario", async ({ secondBuyer }) => {
    const coordinator = clients[0];
    const bodies = [
      { ...input, evidenceReference: "support/concurrent-first" },
      { ...input, buyerUserId: secondBuyer, evidenceReference: "support/concurrent-second" },
    ];
    const before = (await coordinator.query(`SELECT * FROM "${schema}".orders WHERE id = 42`)).rows[0];
    expect(before.buyer_user_id).toBeNull();

    // Hold the row until PostgreSQL confirms BOTH request sessions are waiting.
    // This proves real overlapping transactions, not a lucky sequential replay.
    await coordinator.query("BEGIN");
    await coordinator.query(`SELECT id FROM "${schema}".orders WHERE id = 42 FOR UPDATE`);
    const pending = bodies.map(body =>
      request(app).post("/api/orders/42/ownership").send(body).then(response => response));
    try {
      await expect.poll(async () => {
        // Activity snapshots can be cached for this coordinator transaction.
        await coordinator.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await coordinator.query<{ pid: number }>(`
          SELECT pid FROM pg_stat_activity
          WHERE pid = ANY($1::int[]) AND wait_event_type = 'Lock'
            AND cardinality(pg_blocking_pids(pid)) > 0
        `, [requestPids]);
        return waiting.rows.map(row => row.pid).sort();
      }, { timeout: 2000, interval: 10 }).toEqual([...requestPids].sort());
    } finally {
      // Release locks and drain requests even if the overlap assertion fails.
      await coordinator.query("ROLLBACK");
      await Promise.allSettled(pending);
    }
    const responses = await Promise.all(pending);
    expect(fixtures.transaction).toHaveBeenCalledTimes(2);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const winnerIndex = responses.findIndex(response => response.status === 200);
    const winner = responses[winnerIndex];
    expect(responses[1 - winnerIndex].body).toEqual({
      error: "Order already owned or previously recovered",
    });

    // Check committed state from the third connection, not either transaction.
    const order = (await coordinator.query(`SELECT * FROM "${schema}".orders WHERE id = 42`)).rows[0];
    const audits = (await coordinator.query(`SELECT * FROM "${schema}".order_ownership_recoveries`)).rows;
    expect(audits).toHaveLength(1);
    const audit = audits[0];
    expect(audit).toMatchObject({
      order_id: 42,
      buyer_user_id: bodies[winnerIndex].buyerUserId,
      operator_user_id: "operator-local",
      operator_clerk_id: "operator-clerk",
      verification_method: bodies[winnerIndex].verificationMethod,
      evidence_reference: bodies[winnerIndex].evidenceReference,
    });
    expect(winner.body).toEqual({
      id: audit.id, orderId: audit.order_id, buyerUserId: audit.buyer_user_id,
      operatorUserId: audit.operator_user_id, operatorClerkId: audit.operator_clerk_id,
      verificationMethod: audit.verification_method, evidenceReference: audit.evidence_reference,
      createdAt: audit.created_at.toISOString(),
    });
    expect(order).toEqual({ ...before, buyer_user_id: audit.buyer_user_id });
  }, 15000);
});
// A dedicated connection and TEMP tables exercise PostgreSQL transactions/FKs
// without modifying any real app rows, tables, or sequences.
describe.skipIf(!process.env.DATABASE_URL)("order recovery PostgreSQL persistence", () => {
  const connect = async () => {
    const { pool } = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    return pool.connect();
  };
  let client: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => {
    client = await connect();
    await client.query(`
      CREATE TEMP TABLE users (
        id varchar PRIMARY KEY, email varchar, first_name varchar, last_name varchar,
        profile_image_url varchar, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TEMP TABLE orders (
        id serial PRIMARY KEY, buyer_name text NOT NULL, buyer_email text NOT NULL,
        buyer_user_id varchar REFERENCES users(id) ON DELETE SET NULL,
        status text NOT NULL DEFAULT 'pending', total_amount numeric(10,2) NOT NULL,
        notes text, created_at timestamp NOT NULL DEFAULT now()
      );
    `);
    const migration = (await readFile(
      new URL("../../../../lib/db/scripts/order-ownership-recovery.sql", import.meta.url), "utf8",
    )).replace("CREATE TABLE IF NOT EXISTS", "CREATE TEMP TABLE IF NOT EXISTS");
    await client.query(migration);
    await client.query(migration); // The additive migration is safe to rerun.
    await client.query(`
      ALTER TABLE pg_temp.order_ownership_recoveries
        ADD CONSTRAINT test_audit_failure CHECK (evidence_reference <> 'support/fail');
    `);
    const testDb = drizzle(client);
    fixtures.transaction.mockImplementation(callback => testDb.transaction(callback));
    fixtures.select.mockImplementation(testDb.select.bind(testDb));
  });
  afterAll(async () => {
    if (client) {
      await client.query("DISCARD ALL");
      client.release();
    }
  });
  beforeEach(async () => {
    await client.query(`
      TRUNCATE pg_temp.order_ownership_recoveries, pg_temp.orders, pg_temp.users RESTART IDENTITY;
      INSERT INTO pg_temp.users(id, email) VALUES ('buyer-local', 'different@example.test');
      INSERT INTO pg_temp.orders(id, buyer_name, buyer_email, total_amount)
        VALUES (42, 'Legacy Buyer', 'legacy-contact@example.test', 12.00);
    `);
  });
  const recover = (body = input) => request(app).post("/api/orders/42/ownership").send(body);

  it("persists the verified owner and operator evidence together, without email matching", async () => {
    const before = await request(app).get("/api/orders/42/ownership");
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ orderId: 42, buyerUserId: null, recovery: null });
    const response = await recover();
    expect(response.status).toBe(200);
    const order = (await client.query("SELECT * FROM pg_temp.orders WHERE id = 42")).rows[0];
    const audit = (await client.query("SELECT * FROM pg_temp.order_ownership_recoveries")).rows[0];
    expect(order.buyer_user_id).toBe("buyer-local");
    expect(order.buyer_email).toBe("legacy-contact@example.test");
    expect(audit).toMatchObject({
      order_id: 42, buyer_user_id: "buyer-local", operator_user_id: "operator-local",
      operator_clerk_id: "operator-clerk", verification_method: "receipt_verified",
      evidence_reference: "support/case-123",
    });
    expect(response.body.createdAt).toBe(audit.created_at.toISOString());
    const lookup = await request(app).get("/api/orders/42/ownership");
    expect(lookup.status).toBe(200);
    expect(lookup.body).toEqual({
      orderId: 42, buyerUserId: "buyer-local", recovery: response.body,
    });
    expect((await recover()).status).toBe(409);
    expect((await client.query("SELECT * FROM pg_temp.order_ownership_recoveries")).rowCount).toBe(1);
  });

  it("rolls back assignment when the audit insert fails", async () => {
    expect((await recover({ ...input, evidenceReference: "support/fail" })).status).toBe(500);
    expect((await client.query("SELECT buyer_user_id FROM pg_temp.orders WHERE id = 42")).rows[0].buyer_user_id).toBeNull();
    expect((await client.query("SELECT * FROM pg_temp.order_ownership_recoveries")).rowCount).toBe(0);
    expect((await recover()).status).toBe(200);
  });

  it("preserves existing ownership and never creates recovery evidence for it", async () => {
    await client.query("UPDATE pg_temp.orders SET buyer_user_id = 'buyer-local' WHERE id = 42");
    expect((await recover()).status).toBe(409);
    expect((await client.query("SELECT buyer_user_id FROM pg_temp.orders WHERE id = 42")).rows[0].buyer_user_id).toBe("buyer-local");
    expect((await client.query("SELECT * FROM pg_temp.order_ownership_recoveries")).rowCount).toBe(0);
  });

  it("retains evidence after account deletion and refuses assigning that order again", async () => {
    expect((await recover()).status).toBe(200);
    await client.query("DELETE FROM pg_temp.users WHERE id = 'buyer-local'");
    await client.query("INSERT INTO pg_temp.users(id) VALUES ('new-account')");
    expect((await recover({ ...input, buyerUserId: "new-account" })).status).toBe(409);
    expect((await client.query("SELECT buyer_user_id FROM pg_temp.orders WHERE id = 42")).rows[0].buyer_user_id).toBeNull();
    expect((await client.query("SELECT buyer_user_id FROM pg_temp.order_ownership_recoveries")).rows[0].buyer_user_id).toBe("buyer-local");
    const lookup = await request(app).get("/api/orders/42/ownership");
    expect(lookup.status).toBe(200);
    expect(lookup.body.buyerUserId).toBeNull();
    expect(lookup.body.recovery.buyerUserId).toBe("buyer-local");
  });
});
