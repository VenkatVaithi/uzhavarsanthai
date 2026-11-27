import express from "express";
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
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.dbUser = {
      id: "buyer-local", email: "account@example.test", firstName: null, lastName: null,
      profileImageUrl: null, createdAt: new Date(), updatedAt: new Date(),
    };
    next();
  },
}));

import router from "./orders";

const app = express();
app.use(express.json());
app.use("/api", router);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});

// A single dedicated connection keeps TEMP tables isolated from app data.
// A test-only constraint fails a later item in the bulk write, after the order
// was inserted, exercising real PostgreSQL rollback rather than a mocked undo.
describe.skipIf(!process.env.DATABASE_URL)("atomic checkout PostgreSQL persistence", () => {
  const connect = async () => {
    const { pool } = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    return pool.connect();
  };
  let client: Awaited<ReturnType<typeof connect>>;

  beforeAll(async () => {
    client = await connect();
    await client.query(`
      CREATE TEMP TABLE users (id varchar PRIMARY KEY);
      CREATE TEMP TABLE products (
        id integer PRIMARY KEY, name text NOT NULL, price numeric(10,2) NOT NULL, unit text NOT NULL,
        description text, image_url text, farmer_id integer NOT NULL DEFAULT 1,
        category_id integer NOT NULL DEFAULT 1, in_stock boolean NOT NULL DEFAULT true,
        featured boolean NOT NULL DEFAULT false, created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TEMP TABLE orders (
        id serial PRIMARY KEY, buyer_name text NOT NULL, buyer_email text NOT NULL,
        buyer_user_id varchar REFERENCES users(id) ON DELETE SET NULL,
        status text NOT NULL DEFAULT 'pending', total_amount numeric(10,2) NOT NULL,
        notes text, created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TEMP TABLE order_items (
        id serial PRIMARY KEY, order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        product_id integer NOT NULL REFERENCES products(id),
        quantity numeric(10,3) NOT NULL CHECK (quantity <> 13),
        price_at_order numeric(10,2) NOT NULL
      );
    `);
    const testDb = drizzle(client);
    fixtures.select.mockImplementation(testDb.select.bind(testDb));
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
      TRUNCATE pg_temp.order_items, pg_temp.orders, pg_temp.products, pg_temp.users RESTART IDENTITY;
      INSERT INTO pg_temp.users(id) VALUES ('buyer-local'), ('victim');
      INSERT INTO pg_temp.products(id, name, price, unit)
        VALUES (1, 'Apples', 3.50, 'kg'), (2, 'Honey', 8.00, 'jar');
    `);
  });

  function checkout(signedIn: boolean, quantity = 2) {
    let req = request(app).post("/api/orders");
    if (signedIn) req = req.set("x-test-user", "buyer-clerk");
    return req.send({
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
    const orders = (await client.query("SELECT * FROM pg_temp.orders")).rows;
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      id: response.body.id, buyer_user_id: signedIn ? "buyer-local" : null,
      total_amount: "19.50", status: "pending",
    });
    const items = (await client.query("SELECT * FROM pg_temp.order_items")).rows;
    expect(items).toHaveLength(2);
    expect(items.every(item => item.order_id === response.body.id)).toBe(true);
  });

  it.each([false, true])("rolls back a failed item write without harming existing orders (signed in: %s)", async signedIn => {
    const existing = await checkout(signedIn);
    expect(existing.status).toBe(201);
    const beforeOrders = (await client.query("SELECT * FROM pg_temp.orders ORDER BY id")).rows;
    const beforeItems = (await client.query("SELECT * FROM pg_temp.order_items ORDER BY id")).rows;

    const response = await checkout(signedIn, 13);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect((await client.query("SELECT * FROM pg_temp.orders ORDER BY id")).rows).toEqual(beforeOrders);
    expect((await client.query("SELECT * FROM pg_temp.order_items ORDER BY id")).rows).toEqual(beforeItems);

    // A failed transaction must not leave the connection unusable.
    expect((await checkout(signedIn)).status).toBe(201);
    expect((await client.query("SELECT * FROM pg_temp.orders")).rowCount).toBe(2);
    expect((await client.query("SELECT * FROM pg_temp.order_items")).rowCount).toBe(4);
  });
});
