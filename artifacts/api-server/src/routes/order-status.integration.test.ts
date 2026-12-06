import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn() }));
vi.mock("@workspace/db", async () => ({
  ...await import("../../../../lib/db/src/schema"),
  db: { select: fixtures.select, update: fixtures.update },
}));
vi.mock("@clerk/express", () => ({
  getAuth: () => ({ userId: "status-manager-clerk" }),
  clerkClient: {
    users: { getUser: async () => ({ publicMetadata: { role: "admin" } }) },
  },
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.dbUser = {
      id: "status-manager-local", email: null, firstName: null, lastName: null,
      profileImageUrl: null, createdAt: new Date(), updatedAt: new Date(),
    };
    next();
  },
}));

import router from "./orders";

type TestDb = NodePgDatabase;
type RequestContext = { db: TestDb; beforeWrite?: () => Promise<void> };
const context = new AsyncLocalStorage<RequestContext>();

function createApp(db: TestDb, beforeWrite?: () => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use((_req, _res, next) => context.run({ db, beforeWrite }, next));
  app.use("/api", router);
  app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: "Internal server error" });
  });
  return app;
}

// Only the scheduling boundary is controlled: all reads, compare-and-set
// updates, RETURNING results, and receipt joins execute against PostgreSQL.
// The barrier guarantees both requests have read the old status. Without it,
// cancellation after confirmation is valid and both requests could return 200.
function writeBarrier() {
  let arrived = 0;
  let release!: () => void;
  let reject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, fail) => {
    release = resolve;
    reject = fail;
  });
  const timer = setTimeout(() => reject(new Error("Both status updates did not reach the write barrier")), 3000);
  return {
    wait: async () => {
      if (++arrived === 2) {
        clearTimeout(timer);
        release();
      }
      await ready;
    },
    dispose: () => clearTimeout(timer),
    arrivals: () => arrived,
  };
}

describe.skipIf(!process.env.DATABASE_URL)("order status PostgreSQL persistence and concurrency", () => {
  const schema = `order_status_test_${randomUUID().replaceAll("-", "")}`;
  const connect = async () => {
    const { pool } = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    return pool.connect();
  };
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  let databases: TestDb[];
  let app: ReturnType<typeof createApp>;
  let schemaCreated = false;

  beforeAll(async () => {
    clients.push(await connect());
    await clients[0].query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    clients.push(await connect());
    for (const client of clients) {
      // No public fallback: a missing fixture table must fail, not reach live
      // app data. Separate sessions share only this uniquely named schema.
      await client.query(`SET search_path TO "${schema}"`);
      await client.query("SET statement_timeout = '5s'");
      await client.query("SET lock_timeout = '3s'");
    }
    await clients[0].query(`
      CREATE TABLE "${schema}".orders (
        id integer PRIMARY KEY, buyer_name text NOT NULL, buyer_email text NOT NULL,
        buyer_user_id varchar, status text NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
        total_amount numeric(10,2) NOT NULL, notes text,
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE "${schema}".products (
        id integer PRIMARY KEY, name text NOT NULL, unit text NOT NULL
      );
      CREATE TABLE "${schema}".order_items (
        id integer PRIMARY KEY,
        order_id integer NOT NULL REFERENCES "${schema}".orders(id),
        product_id integer NOT NULL REFERENCES "${schema}".products(id),
        quantity numeric(10,3) NOT NULL, price_at_order numeric(10,2) NOT NULL
      );
    `);
    databases = clients.map(client => drizzle(client));
    fixtures.select.mockImplementation((...args: Parameters<TestDb["select"]>) =>
      context.getStore()!.db.select(...args));
    fixtures.update.mockImplementation((...args: Parameters<TestDb["update"]>) => {
      const { db, beforeWrite } = context.getStore()!;
      const builder = db.update(...args);
      return {
        set: (...values: Parameters<typeof builder.set>) => {
          const update = builder.set(...values);
          return {
            where: (...conditions: Parameters<typeof update.where>) => {
              const query = update.where(...conditions);
              return {
                returning: async () => {
                  await beforeWrite?.();
                  return query.returning();
                },
              };
            },
          };
        },
      };
    });
    app = createApp(databases[0]);
  });

  afterAll(async () => {
    try {
      if (schemaCreated) await clients[0].query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      // Destroy these sessions rather than returning custom search paths to
      // the application's pool, including when setup or assertions fail.
      for (const client of clients) client.release(true);
    }
  });

  beforeEach(async () => {
    await clients[0].query(`
      TRUNCATE "${schema}".order_items, "${schema}".orders, "${schema}".products;
      INSERT INTO "${schema}".orders
        (id, buyer_name, buyer_email, buyer_user_id, status, total_amount, notes, created_at)
        VALUES (42, 'Fixture buyer', 'fixture@example.test', 'fixture-buyer', 'pending',
                12.00, 'Keep receipt unchanged', '2026-01-01'),
               (43, 'Other fixture', 'other@example.test', NULL, 'pending',
                6.00, NULL, '2026-01-02');
      INSERT INTO "${schema}".products VALUES (1, 'Fixture apples', 'kg');
      INSERT INTO "${schema}".order_items VALUES (1, 42, 1, 2, 6.00);
    `);
  });

  async function snapshot() {
    const orders = (await clients[0].query(`SELECT * FROM "${schema}".orders ORDER BY id`)).rows;
    const items = (await clients[0].query(`SELECT * FROM "${schema}".order_items ORDER BY id`)).rows;
    return { orders, items };
  }

  const patch = (target: typeof app, status: string, id: number | string = 42) =>
    request(target).patch(`/api/orders/${id}`).send({ status });

  const states = ["pending", "confirmed", "shipped", "delivered", "cancelled"];
  // Independent expected policy, not imported from the implementation.
  const permitted = new Set([
    "pending:confirmed", "pending:cancelled", "confirmed:shipped",
    "confirmed:cancelled", "shipped:delivered",
  ]);

  it.each(states.flatMap(from => states.map(to => ({ from, to }))))(
    "persists only permitted transitions: $from -> $to",
    async ({ from, to }) => {
      await clients[0].query(`UPDATE "${schema}".orders SET status = $1 WHERE id = 42`, [from]);
      const before = await snapshot();
      const allowed = from === to || permitted.has(`${from}:${to}`);
      const response = await patch(app, to);
      expect(response.status).toBe(allowed ? 200 : 409);
      const expected = structuredClone(before);
      if (allowed) {
        expected.orders[0].status = to;
        expect(response.body).toMatchObject({
          id: 42, status: to, totalAmount: 12,
          items: [{ productId: 1, productName: "Fixture apples", quantity: 2, priceAtOrder: 6, unit: "kg" }],
        });
      }
      expect(await snapshot()).toEqual(expected);
    },
  );

  it.each([
    {}, { status: "" }, { status: null }, { status: 1 }, { status: [] },
    { status: "fulfilled" }, { status: "SHIPPED" }, { status: " shipped " },
    { status: "unknown" }, { status: "toString" }, { status: "__proto__" },
  ])("leaves persisted orders and items intact for invalid body %j", async body => {
    const before = await snapshot();
    const response = await request(app).patch("/api/orders/42").send(body);
    expect(response.status).toBe(400);
    expect(await snapshot()).toEqual(before);
  });

  it.each(["invalid", "0", "-1", "1.5", "9007199254740992"])(
    "leaves persisted orders intact for invalid ID %s",
    async id => {
      const before = await snapshot();
      expect((await patch(app, "confirmed", id)).status).toBe(400);
      expect(await snapshot()).toEqual(before);
    },
  );

  it("does not insert or alter orders when the target does not exist", async () => {
    const before = await snapshot();
    expect((await patch(app, "confirmed", 999)).status).toBe(404);
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["confirmed", "cancelled"], ["cancelled", "confirmed"],
  ])("allows only one stale writer when %s races %s", async (first, second) => {
    const before = await snapshot();
    const barrier = writeBarrier();
    try {
      const responses = await Promise.all([
        patch(createApp(databases[0], barrier.wait), first),
        patch(createApp(databases[1], barrier.wait), second),
      ]);
      expect(barrier.arrivals()).toBe(2);
      expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
      const winnerIndex = responses.findIndex(response => response.status === 200);
      const winner = [first, second][winnerIndex];
      expect(responses[winnerIndex].body.status).toBe(winner);
      expect(responses[1 - winnerIndex].body).toEqual({
        error: "Order status changed; reload the order before retrying",
      });
      const expected = structuredClone(before);
      expected.orders[0].status = winner;
      // Read after both requests finish: the loser must not overwrite the
      // winner, nor alter receipt fields, line items, or another fixture.
      expect(await snapshot()).toEqual(expected);
    } finally {
      barrier.dispose();
    }
  });
});
