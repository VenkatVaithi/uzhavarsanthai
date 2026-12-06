import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const fixtures = vi.hoisted(() => ({
  getUser: vi.fn(), transaction: vi.fn(), select: vi.fn(), where: vi.fn(),
  update: vi.fn(), set: vi.fn(), updateWhere: vi.fn(), returning: vi.fn(),
  insert: vi.fn(), values: vi.fn(),
  auditSelect: vi.fn(), auditWhere: vi.fn(),
}));

vi.mock("@clerk/express", () => ({
  getAuth: (req: express.Request) => ({ userId: req.headers["x-test-user"] ?? null }),
  clerkClient: { users: { getUser: fixtures.getUser } },
}));
vi.mock("@workspace/db", async () => ({
  ...await import("../../../../lib/db/src/schema"),
  db: { transaction: fixtures.transaction, select: fixtures.auditSelect },
}));
vi.mock("../middlewares/requireAuth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../middlewares/requireAuth")>();
  const { getAuth } = await import("@clerk/express");
  return {
    ...original,
    requireAuth: original.createRequireAuth(getAuth, {
      findById: async (id) => ({
        id, email: "operator@example.test", firstName: null, lastName: null,
        profileImageUrl: null, createdAt: new Date(), updatedAt: new Date(),
      }),
      insert: async () => undefined,
    }),
  };
});

import router from "./order-recovery";
import { ordersTable, orderOwnershipRecoveriesTable } from "@workspace/db";

const app = express();
app.use(express.json());
app.use("/api", router);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});
const input = {
  buyerUserId: "buyer-local", verificationMethod: "receipt_verified", evidenceReference: "support/case-123",
};
const audit = {
  id: 7, orderId: 42, ...input, operatorUserId: "operator-clerk",
  operatorClerkId: "operator-clerk", createdAt: new Date("2026-11-13T00:00:00Z"),
};
const tx = {
  select: fixtures.select, update: fixtures.update, insert: fixtures.insert,
};
function selections(...results: unknown[][]) {
  for (const rows of results) {
    fixtures.select.mockImplementationOnce(() => ({
      from: vi.fn().mockReturnThis(),
      where: fixtures.where.mockImplementation(() => Object.assign(Promise.resolve(rows), {
        for: vi.fn().mockResolvedValue(rows),
      })),
    }));
  }
}
function recover(id = "42") {
  return request(app).post(`/api/orders/${id}/ownership`).set("x-test-user", "operator-clerk");
}
beforeEach(() => {
  vi.resetAllMocks();
  fixtures.getUser.mockImplementation(async (id: string) => ({
    id, externalId: null, emailAddresses: [], publicMetadata: { role: "admin" },
  }));
  fixtures.transaction.mockImplementation(async (callback) => callback(tx));
  fixtures.returning.mockResolvedValue([{ id: 42, buyerUserId: input.buyerUserId }]);
  fixtures.updateWhere.mockReturnValue({ returning: fixtures.returning });
  fixtures.set.mockReturnValue({ where: fixtures.updateWhere });
  fixtures.update.mockReturnValue({ set: fixtures.set });
  fixtures.values.mockReturnValue({ returning: async () => [audit] });
  fixtures.insert.mockReturnValue({ values: fixtures.values });
  fixtures.auditSelect.mockReturnValue({
    from: vi.fn().mockReturnValue({
      leftJoin: vi.fn().mockReturnValue({ where: fixtures.auditWhere }),
    }),
  });
  fixtures.auditWhere.mockResolvedValue([{ orderId: 42, buyerUserId: null, recovery: null }]);
});

describe("restricted support access and audit lookup", () => {
  it.each(["/support/order-recovery/access", "/orders/42/ownership"])(
    "requires authentication for %s", async path => {
      const response = await request(app).get(`/api${path}`);
      expect(response.status).toBe(401);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(fixtures.auditSelect).not.toHaveBeenCalled();
    },
  );

  it.each([{}, { role: "buyer" }, { role: "farmer", farmerId: 1 }])(
    "does not expose support or evidence to non-admin metadata %j", async publicMetadata => {
      fixtures.getUser.mockResolvedValue({
        id: "operator-clerk", emailAddresses: [], publicMetadata, unsafeMetadata: { role: "admin" },
      });
      for (const path of ["/support/order-recovery/access", "/orders/42/ownership"]) {
        const response = await request(app).get(`/api${path}`)
          .set("x-test-user", "operator-clerk").query({ role: "admin" });
        expect(response.status).toBe(403);
        expect(response.body).not.toHaveProperty("recovery");
        expect(response.headers["cache-control"]).toBe("private, no-store");
      }
      expect(fixtures.auditSelect).not.toHaveBeenCalled();
    },
  );

  it("confirms current administrator access without reading orders", async () => {
    const response = await request(app).get("/api/support/order-recovery/access")
      .set("x-test-user", "operator-clerk");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ allowed: true });
    expect(fixtures.auditSelect).not.toHaveBeenCalled();
  });

  it("honors revoked grants before audit lookup", async () => {
    fixtures.getUser.mockResolvedValueOnce({
      id: "operator-clerk", emailAddresses: [], publicMetadata: { role: "admin" },
    }).mockResolvedValueOnce({ publicMetadata: {} });
    const response = await request(app).get("/api/orders/42/ownership")
      .set("x-test-user", "operator-clerk");
    expect(response.status).toBe(403);
    expect(fixtures.auditSelect).not.toHaveBeenCalled();
  });

  it.each(["0", "-1", "1.5", "invalid", "2147483648"])(
    "rejects invalid audit ID %s", async id => {
      expect((await request(app).get(`/api/orders/${id}/ownership`)
        .set("x-test-user", "operator-clerk")).status).toBe(400);
      expect(fixtures.auditSelect).not.toHaveBeenCalled();
    },
  );

  it("distinguishes missing orders from orders without a recovery", async () => {
    fixtures.auditWhere.mockResolvedValueOnce([]);
    expect((await request(app).get("/api/orders/42/ownership")
      .set("x-test-user", "operator-clerk")).status).toBe(404);
    const response = await request(app).get("/api/orders/42/ownership")
      .set("x-test-user", "operator-clerk");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ orderId: 42, buyerUserId: null, recovery: null });
  });

  it.each(["buyer-local", null])("returns immutable evidence even after destination deletion: %s", async buyerUserId => {
    fixtures.auditWhere.mockResolvedValue([{ orderId: 42, buyerUserId, recovery: audit }]);
    const response = await request(app).get("/api/orders/42/ownership")
      .set("x-test-user", "operator-clerk");
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body).toEqual({
      orderId: 42, buyerUserId, recovery: { ...audit, createdAt: audit.createdAt.toISOString() },
    });
    expect(new PgDialect().sqlToQuery(fixtures.auditWhere.mock.calls[0][0]).params).toEqual([42]);
    expect(fixtures.update).not.toHaveBeenCalled();
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });
});

describe("verified operator order recovery", () => {
  it("rejects an unauthenticated request without touching the database", async () => {
    expect((await request(app).post("/api/orders/42/ownership").send(input)).status).toBe(401);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });

  it.each([{}, { role: "buyer" }, { role: "farmer", farmerId: 1 }])(
    "rejects non-administrators despite request-supplied grants: %j", async publicMetadata => {
      fixtures.getUser.mockResolvedValue({
        id: "operator-clerk", emailAddresses: [], publicMetadata, unsafeMetadata: { role: "admin" },
      });
      expect((await recover().query({ role: "admin" }).send({ ...input, role: "admin" })).status).toBe(403);
      expect(fixtures.transaction).not.toHaveBeenCalled();
    },
  );

  it("fails closed when the fresh administrator grant lookup fails", async () => {
    fixtures.getUser.mockResolvedValueOnce({
      id: "operator-clerk", emailAddresses: [], publicMetadata: { role: "admin" },
    }).mockRejectedValueOnce(new Error("Permission service unavailable"));
    expect((await recover().send(input)).status).toBe(500);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });

  it("honors revoked administrator access", async () => {
    fixtures.getUser.mockResolvedValueOnce({
      id: "operator-clerk", emailAddresses: [], publicMetadata: { role: "admin" },
    }).mockResolvedValueOnce({ publicMetadata: {} });
    expect((await recover().send(input)).status).toBe(403);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });

  it.each([
    {}, { ...input, buyerUserId: "" }, { ...input, buyerUserId: " " },
    { ...input, verificationMethod: "email_match" }, { ...input, evidenceReference: "" },
    { ...input, evidenceReference: " " }, { ...input, evidenceReference: "x".repeat(201) },
    { ...input, buyerEmail: "same@example.test" }, { ...input, operatorUserId: "forged" },
    { ...input, createdAt: "2020-01-01" }, [input],
  ])("requires bounded independent evidence and refuses extra fields: %j", async body => {
    expect((await recover().send(body)).status).toBe(400);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });

  it.each(["0", "-1", "1.5", "invalid", "2147483648"])("rejects invalid order ID %s", async id => {
    expect((await recover(id).send(input)).status).toBe(400);
    expect(fixtures.transaction).not.toHaveBeenCalled();
  });

  it.each(["another-owner", "buyer-local"])("never overwrites an existing owner %s", async buyerUserId => {
    selections([{ id: 42, buyerUserId }], []);
    expect((await recover().send(input)).status).toBe(409);
    expect(fixtures.update).not.toHaveBeenCalled();
    expect(fixtures.insert).not.toHaveBeenCalled();
  });

  it("refuses recovery after the previously recovered account was deleted", async () => {
    selections([{ id: 42, buyerUserId: null }], [audit]);
    expect((await recover().send(input)).status).toBe(409);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("returns 404 for a missing order", async () => {
    selections([]);
    expect((await recover().send(input)).status).toBe(404);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it("requires an existing local destination account", async () => {
    selections([{ id: 42, buyerUserId: null }], [], []);
    expect((await recover().send(input)).status).toBe(404);
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it.each(["receipt_verified", "payment_record_verified"])(
    "assigns exactly one unclaimed order with server-attributed audit evidence: %s", async verificationMethod => {
      selections([{ id: 42, buyerUserId: null }], [], [{ id: input.buyerUserId, email: "different@example.test" }]);
      const response = await recover().send({ ...input, verificationMethod });
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.body).toEqual({ ...audit, createdAt: audit.createdAt.toISOString() });
      expect(fixtures.transaction).toHaveBeenCalledOnce();
      expect(fixtures.update).toHaveBeenCalledWith(ordersTable);
      expect(fixtures.set).toHaveBeenCalledWith({ buyerUserId: "buyer-local" });
      const query = new PgDialect().sqlToQuery(fixtures.updateWhere.mock.calls[0][0]);
      expect(query.sql).toContain('"orders"."buyer_user_id" is null');
      expect(query.params).toEqual([42]);
      const accountQuery = new PgDialect().sqlToQuery(fixtures.where.mock.calls[2][0]);
      expect(accountQuery.sql).toContain('"users"."id"');
      expect(accountQuery.params).toEqual(["buyer-local"]);
      expect(fixtures.insert).toHaveBeenCalledWith(orderOwnershipRecoveriesTable);
      expect(fixtures.values).toHaveBeenCalledWith({
        orderId: 42, ...input, verificationMethod,
        operatorUserId: "operator-clerk", operatorClerkId: "operator-clerk",
      });
    },
  );

  it("returns a conflict if the guarded ownership update loses a race", async () => {
    selections([{ id: 42, buyerUserId: null }], [], [{ id: "buyer-local" }]);
    fixtures.returning.mockResolvedValue([]);
    expect((await recover().send(input)).status).toBe(409);
    expect(fixtures.insert).not.toHaveBeenCalled();
  });

  it("propagates audit failures through the transaction instead of reporting success", async () => {
    selections([{ id: 42, buyerUserId: null }], [], [{ id: "buyer-local" }]);
    fixtures.values.mockImplementation(() => { throw new Error("Audit unavailable"); });
    expect((await recover().send(input)).status).toBe(500);
  });
});
