import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect, QueryBuilder } from "drizzle-orm/pg-core";

const fixtures = vi.hoisted(() => ({
  getUser: vi.fn(), select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(),
  values: vi.fn(), set: vi.fn(), writeWhere: vi.fn(), returning: vi.fn(),
  farms: [] as unknown[], products: [] as unknown[], accountAvailable: true,
}));

vi.mock("@clerk/express", () => ({
  getAuth: (req: express.Request) => ({ userId: req.headers["x-test-user"] ?? null }),
  clerkClient: { users: { getUser: fixtures.getUser } },
}));
vi.mock("@workspace/db", async () => ({
  ...await import("../../../../lib/db/src/schema"),
  db: {
    select: fixtures.select, insert: fixtures.insert,
    update: fixtures.update, delete: fixtures.delete,
  },
}));
vi.mock("../middlewares/requireAuth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../middlewares/requireAuth")>();
  const { getAuth } = await import("@clerk/express");
  return {
    ...original,
    requireAuth: original.createRequireAuth(getAuth, {
      findById: async (id) => fixtures.accountAvailable ? {
        id, email: null, firstName: null, lastName: null, profileImageUrl: null,
        createdAt: new Date(), updatedAt: new Date(),
      } : undefined,
      insert: async () => undefined,
    }),
  };
});

import { farmersTable } from "@workspace/db";
import farmersRouter from "./farmers";
import productsRouter from "./products";

const app = express();
app.use(express.json());
app.use("/api", farmersRouter, productsRouter);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});

const farm = {
  id: 7, userId: "owner", name: "Farm", location: "Town",
  bio: null, imageUrl: null, createdAt: new Date("2026-01-01"),
};
const product = {
  id: 11, farmerId: 7, name: "Apples", description: null, price: "3.00",
  unit: "kg", imageUrl: null, categoryId: 1, inStock: true, featured: false,
  createdAt: new Date("2026-01-01"),
};
const input = { name: "Apples", price: 3, unit: "kg", farmerId: 7, categoryId: 1 };
const writes = [
  ["patch", "/api/farmers/7", { name: "Changed" }, 200],
  ["delete", "/api/farmers/7", {}, 204],
  ["post", "/api/products", input, 201],
  ["patch", "/api/products/11", { name: "Changed" }, 200],
  ["delete", "/api/products/11", {}, 204],
] as const;

function noWrites() {
  expect(fixtures.insert).not.toHaveBeenCalled();
  expect(fixtures.update).not.toHaveBeenCalled();
  expect(fixtures.delete).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  fixtures.accountAvailable = true;
  fixtures.farms = [farm];
  fixtures.products = [product];
  fixtures.getUser.mockImplementation(async (id: string) => ({
    id, emailAddresses: [], publicMetadata: {},
  }));
  fixtures.select.mockImplementation((fields) => {
    // Use the real SQL builder for the ownership subquery embedded in writes.
    if (fields && Object.keys(fields).length === 1) return new QueryBuilder().select(fields);
    return {
      from: (table: unknown) => {
        const rows = table === farmersTable ? fixtures.farms : fixtures.products;
        const query = {
          leftJoin: () => query,
          where: () => Object.assign(Promise.resolve(rows), { orderBy: async () => rows }),
          orderBy: async () => rows,
        };
        return query;
      },
    };
  });
  fixtures.returning.mockResolvedValue([product]);
  fixtures.writeWhere.mockReturnValue({ returning: fixtures.returning });
  fixtures.set.mockReturnValue({ where: fixtures.writeWhere });
  fixtures.update.mockImplementation((table) => {
    fixtures.returning.mockResolvedValue(table === farmersTable ? [farm] : [product]);
    return { set: fixtures.set };
  });
  fixtures.delete.mockReturnValue({ where: fixtures.writeWhere });
  fixtures.values.mockReturnValue({ returning: fixtures.returning });
  fixtures.insert.mockReturnValue({ values: fixtures.values });
});

describe.each(writes)("%s %s catalog authorization", (method, path, body, success) => {
  it("rejects anonymous writes before reading or changing catalog data", async () => {
    expect((await request(app)[method](path).send(body)).status).toBe(401);
    expect(fixtures.getUser).not.toHaveBeenCalled();
    expect(fixtures.select).not.toHaveBeenCalled();
    noWrites();
  });

  it.each(["buyer", "another-owner"])("rejects %s even with forged permissions", async (user) => {
    const response = await request(app)[method](`${path}?role=admin&farmerId=7`)
      .set("x-test-user", user)
      .send({ ...body, role: "admin", userId: "owner", farmerId: 7 });
    expect(response.status).toBe(403);
    noWrites();
  });

  it("allows the linked owner without granting order-management privileges", async () => {
    expect((await request(app)[method](path).set("x-test-user", "owner").send(body)).status).toBe(success);
  });

  it("allows an administrator to manage another owner's farm", async () => {
    fixtures.getUser.mockImplementation(async (id: string) => ({
      id, emailAddresses: [], publicMetadata: { role: "admin" },
    }));
    expect((await request(app)[method](path).set("x-test-user", "admin").send(body)).status).toBe(success);
  });

  it("does not treat an order-management farm grant as ownership", async () => {
    fixtures.getUser.mockImplementation(async (id: string) => ({
      id, emailAddresses: [], publicMetadata: { role: "farmer", farmerId: 7 },
    }));
    expect((await request(app)[method](path).set("x-test-user", "not-owner").send(body)).status).toBe(403);
    noWrites();
  });

  it("does not trust unsafe metadata", async () => {
    fixtures.getUser.mockImplementation(async (id: string) => ({
      id, emailAddresses: [], publicMetadata: {}, unsafeMetadata: { role: "admin" },
    }));
    expect((await request(app)[method](path).set("x-test-user", "buyer").send(body)).status).toBe(403);
    noWrites();
  });

  it("rejects an unavailable local account", async () => {
    fixtures.accountAvailable = false;
    expect((await request(app)[method](path).set("x-test-user", "owner").send(body)).status).toBe(403);
    noWrites();
  });

  it("fails closed if the fresh permission lookup fails", async () => {
    fixtures.getUser.mockResolvedValueOnce({ id: "owner", emailAddresses: [] })
      .mockRejectedValueOnce(new Error("Permissions unavailable"));
    expect((await request(app)[method](path).set("x-test-user", "owner").send(body)).status).toBe(500);
    noWrites();
  });

  it("does not let an ordinary account manage an unclaimed legacy farm", async () => {
    fixtures.farms = [{ ...farm, userId: null }];
    expect((await request(app)[method](path).set("x-test-user", "owner").send(body)).status).toBe(403);
    noWrites();
  });

  it("allows administrators to manage unclaimed legacy farms", async () => {
    fixtures.farms = [{ ...farm, userId: null }];
    fixtures.getUser.mockImplementation(async (id: string) => ({
      id, emailAddresses: [], publicMetadata: { role: "admin" },
    }));
    expect((await request(app)[method](path).set("x-test-user", "admin").send(body)).status).toBe(success);
  });

  it("returns 404 for a missing farm", async () => {
    fixtures.farms = [];
    expect((await request(app)[method](path).set("x-test-user", "owner").send(body)).status).toBe(404);
    noWrites();
  });
});

describe("catalog write boundaries", () => {
  it.each(["farmers/7", "products/11"])("explains order-history conflicts on %s without changing listings", async (resource) => {
    fixtures.returning.mockRejectedValueOnce({
      cause: { code: "23503", table: "order_items", constraint: "order_items_product_id_products_id_fk" },
    });
    const response = await request(app).delete(`/api/${resource}`).set("x-test-user", "owner");
    expect(response.status).toBe(409);
    expect(response.body.error).toContain("order history");
    expect(response.body.error).toContain("inStock: false");
    expect(fixtures.update).not.toHaveBeenCalled();
  });

  it.each(["farmers/7", "products/11"])("does not disguise unexpected deletion failures on %s", async (resource) => {
    fixtures.returning.mockRejectedValueOnce(new Error("Database unavailable"));
    const response = await request(app).delete(`/api/${resource}`).set("x-test-user", "owner");
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
  });

  it.each(["farmers/7", "products/11"])("returns 404 when the authorized delete no longer matches: %s", async (resource) => {
    fixtures.returning.mockResolvedValueOnce([]);
    expect((await request(app).delete(`/api/${resource}`).set("x-test-user", "owner")).status).toBe(404);
  });

  it.each(["farmers/7", "products/11"])("scopes deletion to the linked owner: %s", async (resource) => {
    expect((await request(app).delete(`/api/${resource}`).set("x-test-user", "owner")).status).toBe(204);
    const query = new PgDialect().sqlToQuery(fixtures.writeWhere.mock.calls[0][0]);
    expect(query.sql).toContain('"farmers"."user_id"');
    expect(query.params).toEqual([resource.startsWith("farmers") ? 7 : 11, "owner"]);
  });

  it.each(["patch", "delete"] as const)("authorizes %s against the stored product farm, not the submitted farm", async (method) => {
    fixtures.farms = [{ ...farm, id: 9, userId: "someone-else" }];
    fixtures.products = [{ ...product, farmerId: 9 }];
    expect((await request(app)[method]("/api/products/11").set("x-test-user", "owner")
      .send({ name: "Changed", farmerId: 7 })).status).toBe(403);
    noWrites();
  });

  it("ignores attempts to transfer farm ownership", async () => {
    await request(app).patch("/api/farmers/7").set("x-test-user", "owner")
      .send({ name: "Changed", userId: "victim", id: 99 });
    expect(fixtures.set).toHaveBeenCalledWith({ name: "Changed" });
    const query = new PgDialect().sqlToQuery(fixtures.writeWhere.mock.calls[0][0]);
    expect(query.sql).toContain('"farmers"."user_id"');
    expect(query.params).toEqual([7, "owner"]);
  });

  it("ignores product reassignment and scopes the write to currently owned farms", async () => {
    await request(app).patch("/api/products/11").set("x-test-user", "owner")
      .send({ name: "Changed", farmerId: 99, id: 99 });
    expect(fixtures.set).toHaveBeenCalledWith({ name: "Changed" });
    const query = new PgDialect().sqlToQuery(fixtures.writeWhere.mock.calls[0][0]);
    expect(query.sql).toContain('"farmers"."user_id"');
    expect(query.params).toEqual([11, "owner"]);
  });

  it.each(["patch", "delete"] as const)("returns 404 for a missing product on %s", async (method) => {
    fixtures.products = [];
    expect((await request(app)[method]("/api/products/11").set("x-test-user", "owner")
      .send({ name: "Changed" })).status).toBe(404);
    noWrites();
  });

  it.each(["0", "-1", "1.5", "bad", "9007199254740992"])("rejects invalid resource IDs: %s", async (id) => {
    for (const resource of ["farmers", "products"]) {
      for (const method of ["patch", "delete"] as const) {
        expect((await request(app)[method](`/api/${resource}/${id}`).set("x-test-user", "owner")
          .send({ name: "Changed" })).status).toBe(400);
      }
    }
    noWrites();
  });

  it.each([{}, { name: 3 }, { farmerId: 99 }])("rejects empty or invalid patches: %j", async (body) => {
    for (const resource of ["farmers/7", "products/11"]) {
      expect((await request(app).patch(`/api/${resource}`).set("x-test-user", "owner").send(body)).status).toBe(400);
    }
    noWrites();
  });

  it("honors admin revocation on the next request", async () => {
    fixtures.getUser.mockImplementation(async (id: string) => ({
      id, emailAddresses: [], publicMetadata: { role: "admin" },
    }));
    expect((await request(app).patch("/api/farmers/7").set("x-test-user", "admin")
      .send({ name: "Changed" })).status).toBe(200);
    fixtures.getUser.mockImplementation(async (id: string) => ({ id, emailAddresses: [], publicMetadata: {} }));
    expect((await request(app).patch("/api/farmers/7").set("x-test-user", "admin")
      .send({ name: "Changed" })).status).toBe(403);
    expect(fixtures.update).toHaveBeenCalledOnce();
  });

  it.each(["/api/farmers", "/api/farmers/7", "/api/products", "/api/products/11", "/api/products/featured"])(
    "keeps public browsing available: %s", async (path) => {
      expect((await request(app).get(path)).status).toBe(200);
      expect(fixtures.getUser).not.toHaveBeenCalled();
      noWrites();
    },
  );
});
