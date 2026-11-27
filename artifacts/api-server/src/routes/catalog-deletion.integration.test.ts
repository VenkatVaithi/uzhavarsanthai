import express from "express";
import request from "supertest";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  select: vi.fn(), delete: vi.fn(), update: vi.fn(),
}));
vi.mock("@workspace/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workspace/db")>(),
  db: { select: fixtures.select, delete: fixtures.delete, update: fixtures.update },
}));
vi.mock("@clerk/express", () => ({
  getAuth: (req: express.Request) => ({ userId: req.headers["x-test-user"] ?? null }),
  clerkClient: { users: { getUser: async (id: string) => ({ publicMetadata: id === "admin" ? { role: "admin" } : {} }) } },
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const id = req.headers["x-test-user"];
    if (typeof id !== "string") {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    req.dbUser = {
      id, email: null, firstName: null, lastName: null, profileImageUrl: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    next();
  },
}));

import { orderItemsTable, productsTable } from "@workspace/db";
import farmersRouter from "./farmers";
import productsRouter from "./products";
import ordersRouter from "./orders";

const app = express();
app.use(express.json());
app.use("/api", farmersRouter, productsRouter, ordersRouter);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});

describe("catalog history schema safeguards", () => {
  it("retains the mandatory product reference without cascading or nulling order items", () => {
    expect(orderItemsTable.productId.notNull).toBe(true);
    const fk = getTableConfig(orderItemsTable).foreignKeys.find(key =>
      key.reference().columns.includes(orderItemsTable.productId));
    expect(fk).toBeDefined();
    expect(fk!.onDelete ?? "no action").toBe("no action");
  });

  it("keeps farm deletion cascading to unordered listings", () => {
    const fk = getTableConfig(productsTable).foreignKeys.find(key =>
      key.reference().columns.includes(productsTable.farmerId));
    expect(fk!.onDelete).toBe("cascade");
  });
});

// One dedicated connection and TEMP tables exercise PostgreSQL's real FK
// enforcement/statement rollback without modifying any application data.
describe.skipIf(!process.env.DATABASE_URL)("catalog deletion PostgreSQL history preservation", () => {
  const connect = async () => {
    const { pool } = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    return pool.connect();
  };
  let client: Awaited<ReturnType<typeof connect>>;

  beforeAll(async () => {
    client = await connect();
    await client.query(`
      CREATE TEMP TABLE farmers (
        id serial PRIMARY KEY, user_id varchar, name text NOT NULL, bio text, location text NOT NULL,
        image_url text, created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TEMP TABLE categories (id serial PRIMARY KEY, name text NOT NULL);
      CREATE TEMP TABLE products (
        id serial PRIMARY KEY, farmer_id integer NOT NULL REFERENCES farmers(id) ON DELETE CASCADE,
        category_id integer NOT NULL REFERENCES categories(id), name text NOT NULL, description text,
        price numeric(10,2) NOT NULL, unit text NOT NULL, image_url text,
        in_stock boolean NOT NULL DEFAULT true, featured boolean NOT NULL DEFAULT false,
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TEMP TABLE orders (
        id serial PRIMARY KEY, buyer_name text NOT NULL, buyer_email text NOT NULL, buyer_user_id varchar,
        status text NOT NULL DEFAULT 'pending', total_amount numeric(10,2) NOT NULL,
        notes text, created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TEMP TABLE order_items (
        id serial PRIMARY KEY, order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        product_id integer NOT NULL CONSTRAINT order_items_product_id_products_id_fk REFERENCES products(id),
        quantity numeric(10,3) NOT NULL, price_at_order numeric(10,2) NOT NULL
      );
    `);
    const testDb = drizzle(client);
    fixtures.select.mockImplementation(testDb.select.bind(testDb));
    fixtures.delete.mockImplementation(testDb.delete.bind(testDb));
    fixtures.update.mockImplementation(testDb.update.bind(testDb));
  });

  afterAll(async () => {
    if (client) {
      await client.query("DISCARD ALL");
      client.release();
    }
  });

  beforeEach(async () => {
    await client.query(`
      TRUNCATE pg_temp.order_items, pg_temp.orders, pg_temp.products, pg_temp.farmers, pg_temp.categories RESTART IDENTITY;
      INSERT INTO pg_temp.farmers(id, user_id, name, location)
        VALUES (7, 'owner', 'Orchard', 'Town'), (8, 'owner-two', 'Unordered farm', 'Town');
      INSERT INTO pg_temp.categories(id, name) VALUES (1, 'Fruit');
      INSERT INTO pg_temp.products(id, farmer_id, category_id, name, price, unit)
        VALUES (11, 7, 1, 'Apples', 3, 'kg'), (12, 7, 1, 'Pears', 4, 'kg'),
               (13, 8, 1, 'Plums', 5, 'kg');
      INSERT INTO pg_temp.orders(id, buyer_name, buyer_email, buyer_user_id, total_amount)
        VALUES (1, 'Buyer', 'buyer@example.test', 'buyer', 6);
      INSERT INTO pg_temp.order_items(order_id, product_id, quantity, price_at_order)
        VALUES (1, 11, 2, 3);
    `);
  });

  async function snapshot() {
    const tables = ["farmers", "products", "orders", "order_items"];
    const rows = [];
    for (const table of tables) {
      rows.push((await client.query(`SELECT * FROM pg_temp.${table} ORDER BY id`)).rows);
    }
    return rows;
  }

  it.each(["pending", "delivered", "cancelled"])(
    "blocks listing and farm deletion without changing a %s receipt or partially cascading", async status => {
      await client.query("UPDATE pg_temp.orders SET status = $1", [status]);
      const before = await snapshot();
      const receipt = await request(app).get("/api/orders/1").set("x-test-user", "buyer");
      expect(receipt.status).toBe(200);
      expect(receipt.body.items).toEqual([
        { productId: 11, productName: "Apples", quantity: 2, priceAtOrder: 3, unit: "kg" },
      ]);
      for (const resource of ["products/11", "farmers/7"]) {
        for (const user of ["owner", "admin"]) {
          const response = await request(app).delete(`/api/${resource}`).set("x-test-user", user);
          expect(response.status).toBe(409);
          expect(response.body.error).toContain("inStock: false");
          expect(await snapshot()).toEqual(before);
        }
      }
      expect((await request(app).get("/api/orders/1").set("x-test-user", "buyer")).body).toEqual(receipt.body);
    },
  );

  it("lets the owner mark a referenced listing out of stock without losing history", async () => {
    const receipt = await request(app).get("/api/orders/1").set("x-test-user", "buyer");
    const response = await request(app).patch("/api/products/11").set("x-test-user", "owner")
      .send({ inStock: false, featured: false });
    expect(response.status).toBe(200);
    expect(response.body.inStock).toBe(false);
    expect((await request(app).get("/api/orders/1").set("x-test-user", "buyer")).body).toEqual(receipt.body);
    expect((await client.query("SELECT farmer_id FROM pg_temp.products WHERE id = 11")).rows[0].farmer_id).toBe(7);
  });

  it("deletes an unordered listing and cascades an unordered farm without changing orders", async () => {
    const receipt = await request(app).get("/api/orders/1").set("x-test-user", "buyer");
    expect((await request(app).delete("/api/products/12").set("x-test-user", "owner")).status).toBe(204);
    expect((await request(app).delete("/api/farmers/8").set("x-test-user", "owner-two")).status).toBe(204);
    expect((await client.query("SELECT id FROM pg_temp.products ORDER BY id")).rows).toEqual([{ id: 11 }]);
    expect((await client.query("SELECT id FROM pg_temp.farmers ORDER BY id")).rows).toEqual([{ id: 7 }]);
    expect((await request(app).get("/api/orders/1").set("x-test-user", "buyer")).body).toEqual(receipt.body);
  });

  it("does not reveal history conflicts to nonowners or accept forged permissions", async () => {
    const before = await snapshot();
    for (const resource of ["products/11", "farmers/7"]) {
      expect((await request(app).delete(`/api/${resource}`)).status).toBe(401);
      expect((await request(app).delete(`/api/${resource}?role=admin`).set("x-test-user", "buyer")
        .send({ role: "admin", farmerId: 7 })).status).toBe(403);
    }
    expect(await snapshot()).toEqual(before);
  });
});
