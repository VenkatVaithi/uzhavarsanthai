import express from "express";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import request from "supertest";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
vi.mock("@workspace/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workspace/db")>(),
  db: { select: fixtures.select, transaction: fixtures.transaction },
}));
vi.mock("@clerk/express", () => ({
  getAuth: (req: express.Request) => ({ userId: req.headers["x-test-user"] ?? null }),
  clerkClient: { users: { getUser: vi.fn() } },
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.headers["x-test-user"]) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    req.dbUser = {
      id: req.headers["x-test-user"] === "buyer-clerk" ? "buyer-local" : "victim",
      email: "account@example.test", firstName: null, lastName: null,
      profileImageUrl: null, createdAt: new Date(), updatedAt: new Date(),
    };
    next();
  },
}));

import router from "./orders";

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (req.headers["x-test-lose-response"]) {
    // Destroy the connection only when the route tries to send its committed
    // receipt, not before the purchase or during the transaction.
    res.json = () => { res.destroy(); return res; };
  }
  next();
});
app.use("/api", router);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});

// A dedicated schema allows multiple independent PostgreSQL connections to race
// against the same unique index without touching real application data.
describe.skipIf(!process.env.DATABASE_URL)("atomic checkout PostgreSQL persistence", () => {
  const schema = `checkout_${randomUUID().replaceAll("-", "")}`;
  const connect = async () => {
    const { pool } = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    return pool.connect();
  };
  let client: Awaited<ReturnType<typeof connect>>;

  beforeAll(async () => {
    client = await connect();
    await client.query(`
      CREATE SCHEMA "${schema}";
      SET search_path TO "${schema}";
      CREATE TABLE users (id varchar PRIMARY KEY);
      CREATE TABLE products (
        id integer PRIMARY KEY, name text NOT NULL, price numeric(10,2) NOT NULL, unit text NOT NULL,
        description text, image_url text, farmer_id integer NOT NULL DEFAULT 1,
        category_id integer NOT NULL DEFAULT 1, in_stock boolean NOT NULL DEFAULT true,
        featured boolean NOT NULL DEFAULT false, created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE orders (
        id serial PRIMARY KEY, buyer_name text NOT NULL, buyer_email text NOT NULL,
        buyer_user_id varchar REFERENCES users(id) ON DELETE SET NULL,
        status text NOT NULL DEFAULT 'pending', total_amount numeric(10,2) NOT NULL,
        notes text, created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE order_items (
        id serial PRIMARY KEY, order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        product_id integer NOT NULL REFERENCES products(id),
        quantity numeric(10,3) NOT NULL CHECK (quantity <> 13),
        price_at_order numeric(10,2) NOT NULL
      );
      CREATE TABLE order_checkout_attempts (
        scope text NOT NULL, key_hash text NOT NULL, request_hash text NOT NULL,
        order_id integer REFERENCES orders(id), receipt jsonb,
        PRIMARY KEY(scope, key_hash)
      );
    `);
    const testDb = drizzle(client);
    fixtures.select.mockImplementation(testDb.select.bind(testDb));
    fixtures.transaction.mockImplementation(async callback => {
      const connection = await connect();
      try {
        return await drizzle(connection).transaction(async tx => {
          await tx.execute(sql.raw(`SET LOCAL search_path TO "${schema}"`));
          return callback(tx);
        });
      } finally {
        connection.release();
      }
    });
  });

  afterAll(async () => {
    if (client) {
      await client.query(`DROP SCHEMA "${schema}" CASCADE; RESET search_path`);
      client.release();
    }
  });

  beforeEach(async () => {
    await client.query(`
      TRUNCATE order_checkout_attempts, order_items, orders, products, users RESTART IDENTITY;
      INSERT INTO users(id) VALUES ('buyer-local'), ('victim');
      INSERT INTO products(id, name, price, unit)
        VALUES (1, 'Apples', 3.50, 'kg'), (2, 'Honey', 8.00, 'jar');
    `);
  });

  function checkout(signedIn: boolean, quantity = 2, key = randomUUID(), loseResponse = false, user = "buyer-clerk") {
    let req = request(app).post("/api/orders");
    if (signedIn) req = req.set("x-test-user", user);
    if (loseResponse) req = req.set("x-test-lose-response", "1");
    return req.send({
      checkoutAttemptKey: key,
      buyerName: "Buyer", buyerEmail: "contact@example.test", buyerUserId: "victim",
      notes: "Pickup", totalAmount: 0, status: "delivered",
      items: [{ productId: 1, quantity: 1 }, { productId: 2, quantity }],
    });
  }

  it.each([false, true])("commits a complete receipt with server-owned fields (signed in: %s)", async signedIn => {
    const response = await checkout(signedIn);
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      buyerName: "Buyer", buyerEmail: "contact@example.test", notes: "Pickup",
      totalAmount: 19.5, status: "pending",
    });
    expect(response.body).not.toHaveProperty("buyerUserId");
    expect(response.body.items).toEqual(expect.arrayContaining([
      { productId: 1, productName: "Apples", quantity: 1, priceAtOrder: 3.5, unit: "kg" },
      { productId: 2, productName: "Honey", quantity: 2, priceAtOrder: 8, unit: "jar" },
    ]));
    expect(response.body.items).toHaveLength(2);
    const orders = (await client.query("SELECT * FROM orders")).rows;
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      id: response.body.id, buyer_user_id: signedIn ? "buyer-local" : null,
      total_amount: "19.50", status: "pending",
    });
    const items = (await client.query("SELECT * FROM order_items")).rows;
    expect(items).toHaveLength(2);
    expect(items.every(item => item.order_id === response.body.id)).toBe(true);
  });

  it.each([false, true])("rolls back a failed item write without harming existing orders (signed in: %s)", async signedIn => {
    const existing = await checkout(signedIn);
    expect(existing.status).toBe(201);
    const beforeOrders = (await client.query("SELECT * FROM orders ORDER BY id")).rows;
    const beforeItems = (await client.query("SELECT * FROM order_items ORDER BY id")).rows;

    const key = randomUUID();
    const response = await checkout(signedIn, 13, key);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect((await client.query("SELECT * FROM orders ORDER BY id")).rows).toEqual(beforeOrders);
    expect((await client.query("SELECT * FROM order_items ORDER BY id")).rows).toEqual(beforeItems);
    expect((await client.query("SELECT * FROM order_checkout_attempts")).rowCount).toBe(1);

    // A failed transaction must not leave the connection unusable.
    expect((await checkout(signedIn, 2, key)).status).toBe(201);
    expect((await client.query("SELECT * FROM orders")).rowCount).toBe(2);
    expect((await client.query("SELECT * FROM order_items")).rowCount).toBe(4);
  });

  it.each([false, true])("returns one identical receipt for simultaneous retries (signed in: %s)", async signedIn => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 6 }, () => checkout(signedIn, 2, key)));
    for (const result of results) {
      expect(result.status).toBe(201);
      expect(result.body).toEqual(results[0].body);
      expect(result.headers["cache-control"]).toBe("private, no-store");
    }
    expect((await client.query("SELECT * FROM orders")).rowCount).toBe(1);
    expect((await client.query("SELECT * FROM order_items")).rowCount).toBe(2);
    const attempts = (await client.query("SELECT * FROM order_checkout_attempts")).rows;
    expect(attempts).toHaveLength(1);
    expect(JSON.stringify(attempts)).not.toContain(key);
  });

  it.each([false, true])("replays after a committed receipt is lost (signed in: %s)", async signedIn => {
    const key = randomUUID();
    await expect(checkout(signedIn, 2, key, true)).rejects.toThrow();
    const [saved] = (await client.query("SELECT receipt FROM order_checkout_attempts")).rows;
    expect(saved).toBeDefined();
    // Catalog and fulfillment changes must not alter a checkout replay.
    await client.query("UPDATE products SET name = 'Renamed', price = 99, in_stock = false; UPDATE orders SET status = 'shipped'");
    const retry = await checkout(signedIn, 2, key);
    expect(retry.status).toBe(201);
    expect(retry.body).toEqual(saved.receipt);
    expect((await client.query("SELECT * FROM orders")).rowCount).toBe(1);
    expect((await client.query("SELECT * FROM order_items")).rowCount).toBe(2);
  });

  it("isolates buyers and guests even if they submit the same key and contact details", async () => {
    const key = randomUUID();
    const first = await checkout(true, 2, key);
    const other = await checkout(true, 2, key, false, "another-buyer");
    const guest = await checkout(false, 2, key);
    expect([first.status, other.status, guest.status]).toEqual([201, 201, 201]);
    expect(new Set([first.body.id, other.body.id, guest.body.id]).size).toBe(3);
    expect((await checkout(false, 2, key)).body).toEqual(guest.body);
    // Removing a buyer must not turn their former attempt into a guest receipt.
    await client.query("DELETE FROM users WHERE id = 'buyer-local'");
    expect((await checkout(false, 2, key)).body).toEqual(guest.body);
    expect((await checkout(false, 2, randomUUID())).body.id).not.toBe(guest.body.id);
  });

  it.each([false, true])("rejects changed payloads on an existing attempt (signed in: %s)", async signedIn => {
    const key = randomUUID();
    const first = await checkout(signedIn, 2, key);
    expect(first.status).toBe(201);
    expect((await checkout(signedIn, 3, key)).status).toBe(409);
    expect((await checkout(signedIn, 2, key)).body).toEqual(first.body);
    expect((await client.query("SELECT * FROM orders")).rowCount).toBe(1);
  });

  it("resolves simultaneous conflicting payloads without creating a second purchase", async () => {
    const key = randomUUID();
    const results = await Promise.all([checkout(true, 2, key), checkout(true, 3, key)]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await client.query("SELECT * FROM orders")).rowCount).toBe(1);
    expect((await client.query("SELECT * FROM order_items")).rowCount).toBe(2);
  });

  it("does not accept another guest attempt as access to an existing guest receipt", async () => {
    const first = await checkout(false);
    const differentAttempt = await checkout(false);
    expect(first.status).toBe(201);
    expect(differentAttempt.status).toBe(201);
    expect(differentAttempt.body.id).not.toBe(first.body.id);
    expect((await request(app).get(`/api/orders/${first.body.id}`)).status).toBe(401);
  });
});
