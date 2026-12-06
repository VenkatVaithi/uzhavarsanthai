import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { orderCheckoutAttemptsTable } from "@workspace/db";

const fixtures = vi.hoisted(() => ({
  getUser: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  updateWhere: vi.fn(),
  returning: vi.fn(),
  insert: vi.fn(),
  transaction: vi.fn(),
  txInsert: vi.fn(),
  values: vi.fn(),
  where: vi.fn(),
}));

vi.mock("@clerk/express", () => ({
  getAuth: (req: express.Request) => ({ userId: req.headers["x-test-user"] ?? null }),
  clerkClient: { users: { getUser: fixtures.getUser } },
}));

vi.mock("@workspace/db", async () => ({
  ...await import("../../../../lib/db/src/schema"),
  db: {
    select: fixtures.select, update: fixtures.update, insert: fixtures.insert,
    transaction: fixtures.transaction,
  },
}));

vi.mock("../middlewares/requireAuth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../middlewares/requireAuth")>();
  const { getAuth } = await import("@clerk/express");
  return {
    ...original,
    requireAuth: original.createRequireAuth(getAuth, {
      findById: async (id) => ({
        id, email: "buyer@example.test", firstName: null, lastName: null,
        profileImageUrl: null, createdAt: new Date(), updatedAt: new Date(),
      }),
      insert: async () => undefined,
    }),
  };
});

import ordersRouter from "./orders";

const app = express();
app.use(express.json());
app.use("/api", ordersRouter);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});

const order = {
  id: 42, buyerName: "Buyer", buyerEmail: "buyer@example.test",
  buyerUserId: "user_fixture",
  status: "confirmed", totalAmount: "12.00", notes: null,
  createdAt: new Date("2026-01-01"),
};

describe("pickup order validation", () => {
  it.each([0, -1, 1.5, 1000, "2"])("rejects invalid quantity %s without saving", async quantity => {
    const response = await request(app).post("/api/orders").send({
      buyerName: "Buyer", buyerEmail: "buyer@example.test",
      items: [{ productId: 1, quantity }],
    });
    expect(response.status).toBe(400);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });
  it.each([
    { buyerName: "   ", buyerEmail: "buyer@example.test" },
    { buyerName: "Buyer", buyerEmail: "not-an-email" },
  ])("requires a name and valid contact email", async contact => {
    const response = await request(app).post("/api/orders").send({
      ...contact, items: [{ productId: 1, quantity: 1 }],
    });
    expect(response.status).toBe(400);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });
});
const checkoutAttemptKey = "02ed187a-4d33-43dd-a668-91d24b6221c4";
const transaction = () => ({
  insert: fixtures.txInsert,
  select: fixtures.select,
  update: () => ({ set: () => ({ where: async () => undefined }) }),
});

function selections(...results: unknown[][]) {
  for (const rows of results) {
    fixtures.select.mockImplementationOnce(() => {
      const query = {
        from: vi.fn().mockReturnThis(),
        leftJoin: vi.fn().mockReturnThis(),
        where: fixtures.where.mockImplementation(() => Object.assign(Promise.resolve(rows), {
          orderBy: async () => rows,
        })),
      };
      return query;
    });
  }
}

function patch(id: number | string = 42) {
  return request(app).patch(`/api/orders/${id}`).set("x-test-user", "user_fixture");
}

beforeEach(() => {
  fixtures.select.mockReset();
  fixtures.update.mockReset();
  fixtures.getUser.mockReset().mockImplementation(async (id: string) => ({
    id, externalId: null, emailAddresses: [], publicMetadata: {},
  }));
  fixtures.where.mockReset();
  fixtures.insert.mockReset().mockReturnValue({ values: fixtures.values });
  fixtures.txInsert.mockReset().mockImplementation(table => table === orderCheckoutAttemptsTable
    ? { values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ scope: "guest" }] }) }) }
    : { values: fixtures.values });
  fixtures.transaction.mockReset().mockImplementation(async callback => callback(transaction()));
  fixtures.values.mockReset().mockImplementation(value => ({
    returning: async () => Array.isArray(value) ? value : [order],
  }));
  fixtures.returning.mockReset().mockResolvedValue([order]);
  fixtures.updateWhere.mockReset().mockReturnValue({ returning: fixtures.returning });
  fixtures.set.mockReset().mockReturnValue({ where: fixtures.updateWhere });
  fixtures.update.mockReturnValue({
    set: fixtures.set,
  });
});

describe("PATCH /api/orders/:id authorization", () => {
  it("requires authentication before validating input or touching orders", async () => {
    const response = await request(app).patch("/api/orders/42").send({ status: "fulfilled" });
    expect(response.status).toBe(401);
    expect(fixtures.getUser).not.toHaveBeenCalled();
    expect(fixtures.select).not.toHaveBeenCalled();
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it.each([
    {}, { role: "buyer" }, { role: "unknown" }, { role: "farmer" },
    { role: "farmer", farmerId: "1" }, { role: "farmer", farmerId: 0 },
    { role: "farmer", farmerId: -1 }, { role: "farmer", farmerId: 1.5 },
  ])("denies missing or invalid management grants: %j", async (publicMetadata) => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata });
    const response = await patch().send({ status: "fulfilled", role: "admin", farmerId: 1 });
    expect(response.status).toBe(403);
    expect(fixtures.select).not.toHaveBeenCalled();
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("does not accept roles from user-editable metadata or query strings", async () => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: {}, unsafeMetadata: { role: "admin" } });
    const response = await patch("42?role=admin&farmerId=1").send({ status: "fulfilled" });
    expect(response.status).toBe(403);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it.each([
    [{ farmerId: 2 }],
    [{ farmerId: 1 }, { farmerId: 2 }],
    [{ farmerId: null }],
    [],
  ])("denies other-farm, mixed-farm, unresolved, or empty orders: %j", async (...items) => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: { role: "farmer", farmerId: 1 } });
    selections(items);
    const response = await patch().send({ status: "confirmed" });
    expect(response.status).toBe(403);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("lets a farmer update an order belonging exclusively to their farm", async () => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: { role: "farmer", farmerId: 1 } });
    selections([{ farmerId: 1 }, { farmerId: 1 }], [{ ...order, status: "pending" }], [order], []);
    const response = await patch().send({ status: "confirmed" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: 42, status: "confirmed" });
    expect(fixtures.getUser).toHaveBeenCalledWith("user_fixture");
    expect(fixtures.update).toHaveBeenCalledOnce();
  });

  it("lets an administrator update any order without a farm assignment", async () => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: { role: "admin" } });
    selections([{ ...order, status: "pending" }], [order], []);
    const response = await patch().send({ status: "confirmed" });
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("confirmed");
    expect(fixtures.update).toHaveBeenCalledOnce();
  });

  it("returns 404 for an administrator updating a missing order", async () => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: { role: "admin" } });
    selections([]);
    expect((await patch().send({ status: "confirmed" })).status).toBe(404);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it.each(["invalid", "0", "-1", "1.5"])("rejects invalid IDs: %s", async (id) => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: { role: "admin" } });
    expect((await patch(id).send({ status: "fulfilled" })).status).toBe(400);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it.each([{}, { status: "" }, { status: 1 }])("rejects invalid status input: %j", async (body) => {
    fixtures.getUser.mockResolvedValue({ id: "user_fixture", emailAddresses: [], publicMetadata: { role: "admin" } });
    expect((await patch().send(body)).status).toBe(400);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("fails closed when permission lookup fails", async () => {
    fixtures.getUser.mockRejectedValue(new Error("Clerk unavailable"));
    expect((await patch().send({ status: "fulfilled" })).status).toBe(500);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("honors a revoked grant on the next request", async () => {
    fixtures.getUser.mockResolvedValueOnce({ id: "user_fixture", emailAddresses: [], publicMetadata: {} })
      .mockResolvedValueOnce({ publicMetadata: { role: "admin" } })
      .mockResolvedValueOnce({ id: "user_fixture", emailAddresses: [], publicMetadata: {} })
      .mockResolvedValueOnce({ publicMetadata: { role: "buyer" } });
    selections([{ ...order, status: "pending" }], [order], []);
    expect((await patch().send({ status: "confirmed" })).status).toBe(200);
    expect((await patch().send({ status: "confirmed" })).status).toBe(403);
    expect(fixtures.update).toHaveBeenCalledOnce();
  });
});

describe("fulfillment status validation and transitions", () => {
  const states = ["pending", "confirmed", "shipped", "delivered", "cancelled"] as const;
  // Independent expected policy: test every pair, not just selected examples.
  const permitted = new Set([
    "pending:confirmed", "pending:cancelled", "confirmed:shipped",
    "confirmed:cancelled", "shipped:delivered",
  ]);

  beforeEach(() => {
    fixtures.getUser.mockResolvedValue({
      id: "user_fixture", emailAddresses: [], publicMetadata: { role: "admin" },
    });
  });

  it.each([
    {}, { status: "" }, { status: null }, { status: 1 }, { status: [] },
    { status: "fulfilled" }, { status: "SHIPPED" }, { status: " shipped " },
    { status: "unknown" }, { status: "toString" }, { status: "__proto__" },
  ])("rejects malformed or unsupported input without changing the order: %j", async body => {
    const stored = { ...order, status: "pending" };
    const snapshot = structuredClone(stored);
    selections([stored], [stored], []);
    expect((await patch().send(body)).status).toBe(400);
    expect(fixtures.update).not.toHaveBeenCalled();
    expect(stored).toEqual(snapshot);
    const read = await request(app).get("/api/orders/42").set("x-test-user", "user_fixture");
    expect(read.body.status).toBe("pending");
  });

  it.each(states.flatMap(from => states.map(to => ({ from, to }))))(
    "$from -> $to follows the fulfillment policy",
    async ({ from, to }) => {
      const stored = { ...order, status: from };
      const snapshot = structuredClone(stored);
      const allowed = from === to || permitted.has(`${from}:${to}`);
      selections([stored], [stored], []);
      fixtures.returning.mockImplementation(async () => {
        // Model persistence at the write boundary, not just the response.
        Object.assign(stored, fixtures.set.mock.lastCall![0]);
        return [stored];
      });

      const response = await patch().send({ status: to });
      expect(response.status).toBe(allowed ? 200 : 409);
      if (allowed && from !== to) {
        expect(stored).toEqual({ ...snapshot, status: to });
        expect(response.body.status).toBe(to);
        expect(fixtures.update).toHaveBeenCalledOnce();
        const query = new PgDialect().sqlToQuery(fixtures.updateWhere.mock.calls[0][0]);
        expect(query.sql).toContain('"orders"."status" =');
        expect(query.params).toEqual([42, from]);
      } else {
        expect(fixtures.update).not.toHaveBeenCalled();
        expect(stored).toEqual(snapshot);
        if (allowed) expect(response.body.status).toBe(from);
      }
    },
  );

  it.each(["fulfilled", "unknown", "__proto__"])("fails closed for legacy stored status %s", async status => {
    selections([{ ...order, status }]);
    expect((await patch().send({ status: "confirmed" })).status).toBe(409);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("rejects a stale update rather than overwriting a concurrent cancellation", async () => {
    const stored = { ...order, status: "cancelled" };
    const snapshot = structuredClone(stored);
    selections([{ ...stored, status: "pending" }]);
    fixtures.returning.mockResolvedValue([]);
    const response = await patch().send({ status: "confirmed" });
    expect(response.status).toBe(409);
    expect(response.body.error).toContain("reload");
    const query = new PgDialect().sqlToQuery(fixtures.updateWhere.mock.calls[0][0]);
    expect(query.params).toEqual([42, "pending"]);
    expect(stored).toEqual(snapshot);
  });
});

describe("shopper order ownership", () => {
  it("filters history by account ID, never by email", async () => {
    selections([]);
    const response = await request(app).get("/api/orders?buyerEmail=victim@example.test")
      .set("x-test-user", "user_fixture");
    expect(response.status).toBe(200);
    const query = new PgDialect().sqlToQuery(fixtures.where.mock.calls[0][0]);
    expect(query.sql).toContain('"orders"."buyer_user_id"');
    expect(query.params).toEqual(["user_fixture"]);
    expect(response.headers["cache-control"]).toBe("private, no-store");
  });

  it.each(["another-user", null])("denies same-email orders owned by %s", async buyerUserId => {
    selections([{ ...order, buyerUserId }]);
    const response = await request(app).get("/api/orders/42").set("x-test-user", "user_fixture");
    expect(response.status).toBe(404);
    expect(fixtures.select).toHaveBeenCalledOnce();
  });

  it("allows the owner to read an order even if its contact email differs", async () => {
    const owned = { ...order, buyerEmail: "old-contact@example.test" };
    selections([owned], [owned], []);
    const response = await request(app).get("/api/orders/42").set("x-test-user", "user_fixture");
    expect(response.status).toBe(200);
    expect(response.body.buyerEmail).toBe(owned.buyerEmail);
    expect(response.body).not.toHaveProperty("buyerUserId");
  });

  it.each([null, "user_fixture"])("assigns checkout ownership from the session (%s), not input", async userId => {
    selections([{ id: 1, name: "Apples", unit: "kg", price: "12.00", inStock: true }], [order], []);
    let req = request(app).post("/api/orders");
    if (userId) req = req.set("x-test-user", userId);
    const response = await req.send({
      checkoutAttemptKey,
      buyerName: "Buyer", buyerEmail: "any-contact@example.test", buyerUserId: "victim",
      items: [{ productId: 1, quantity: 1 }],
    });
    expect(response.status).toBe(201);
    expect(fixtures.values.mock.calls[0][0]).toMatchObject({ buyerUserId: userId });
    expect(fixtures.transaction).toHaveBeenCalledOnce();
    expect(fixtures.txInsert).toHaveBeenCalledTimes(3);
    expect(fixtures.insert).not.toHaveBeenCalled();
  });
});

describe("atomic checkout failures", () => {
  const input = {
    checkoutAttemptKey,
    buyerName: "Buyer", buyerEmail: "any-contact@example.test", buyerUserId: "victim",
    items: [{ productId: 1, quantity: 1 }],
  };

  it.each([null, "user_fixture"])("does not return a receipt when items fail (%s)", async userId => {
    selections([{ id: 1, price: "12.00", inStock: true }]);
    fixtures.values.mockImplementationOnce(() => ({ returning: async () => [order] }))
      .mockRejectedValueOnce(new Error("Injected item write failure"));
    let req = request(app).post("/api/orders");
    if (userId) req = req.set("x-test-user", userId);
    const response = await req.send(input);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect(fixtures.transaction).toHaveBeenCalledOnce();
    expect(fixtures.values.mock.calls[0][0]).toMatchObject({ buyerUserId: userId });
    expect(fixtures.txInsert).toHaveBeenCalledTimes(3);
    expect(fixtures.insert).not.toHaveBeenCalled();
    // Receipt reads must not happen after a failed write.
    expect(fixtures.select).toHaveBeenCalledOnce();
  });

  it("does not return a receipt when the transaction fails to commit", async () => {
    selections([{ id: 1, price: "12.00", inStock: true }]);
    fixtures.transaction.mockImplementationOnce(async callback => {
      await callback(transaction());
      throw new Error("Injected commit failure");
    });
    const response = await request(app).post("/api/orders").send(input);
    expect(response.status).toBe(500);
    expect(response.body).not.toHaveProperty("id");
    expect(fixtures.select).toHaveBeenCalledOnce();
  });
});

describe("checkout availability", () => {
  const available = { id: 1, name: "Carrots", price: "12.00", inStock: true };
  const unavailable = { id: 2, name: "Honey", price: "8.00", inStock: false };

  it.each([null, "user_fixture"])(
    "rejects single and mixed unavailable carts without writes (%s)",
    async userId => {
      for (const items of [
        [{ productId: 2, quantity: 1 }],
        [{ productId: 1, quantity: 1 }, { productId: 2, quantity: 1 }],
        [{ productId: 2, quantity: 1 }, { productId: 1, quantity: 1 }],
      ]) {
        fixtures.transaction.mockClear();
        fixtures.txInsert.mockClear();
        selections([available, unavailable]);
        let req = request(app).post("/api/orders");
        if (userId) req = req.set("x-test-user", userId);
        const response = await req.send({
          checkoutAttemptKey,
          buyerName: "Buyer", buyerEmail: "buyer@example.test", items,
        });
        expect(response.status).toBe(409);
        expect(response.body).toEqual({
          error: "Honey is out of stock. Go back to your cart and remove it before placing your order.",
        });
        expect(fixtures.transaction).toHaveBeenCalledOnce();
        expect(fixtures.insert).not.toHaveBeenCalled();
        expect(fixtures.txInsert).toHaveBeenCalledOnce();
        expect(fixtures.values).not.toHaveBeenCalled();
      }
    },
  );

  it("still rejects missing products without any order writes", async () => {
    selections([available]);
    const response = await request(app).post("/api/orders").send({
      checkoutAttemptKey,
      buyerName: "Buyer", buyerEmail: "buyer@example.test",
      items: [{ productId: 1, quantity: 1 }, { productId: 999, quantity: 1 }],
    });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Product 999 not found" });
    expect(fixtures.transaction).toHaveBeenCalledOnce();
    expect(fixtures.insert).not.toHaveBeenCalled();
    expect(fixtures.txInsert).toHaveBeenCalledOnce();
    expect(fixtures.values).not.toHaveBeenCalled();
  });
});

describe("legacy checkout attempt validation", () => {
  it.each([undefined, "", "guessable-key", "02ed187a-4d33-13dd-a668-91d24b6221c4", "02ed187a-4d33-43dd-a668-91d24b6221c4-extra"])(
    "rejects missing or malformed attempt keys: %s", async key => {
      const response = await request(app).post("/api/orders").send({
        checkoutAttemptKey: key, buyerName: "Buyer", buyerEmail: "contact@example.test",
        items: [{ productId: 1, quantity: 1 }],
      });
      expect(response.status).toBe(400);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(fixtures.transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    [], [{ productId: 1.5, quantity: 1 }],
    [{ productId: 1, quantity: 0 }], [{ productId: 1, quantity: -1 }],
  ].map(items => ({ items })))("retains legacy item validation: $items", async ({ items }) => {
    const response = await request(app).post("/api/orders").send({
      checkoutAttemptKey, buyerName: "Buyer", buyerEmail: "contact@example.test", items,
    });
    expect(response.status).toBe(400);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });
});
