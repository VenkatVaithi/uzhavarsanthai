import express from "express";
import request from "supertest";
import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@workspace/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workspace/db")>(),
  db: { transaction: fixtures.transaction },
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
  });
});
