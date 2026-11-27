import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const fixtures = vi.hoisted(() => ({
  select: vi.fn(), insert: vi.fn(), where: vi.fn(), values: vi.fn(),
  conflict: vi.fn(), rows: [] as unknown[],
}));

vi.mock("@clerk/express", () => ({
  clerkClient: { users: { getUser: async (id: string) => ({
    id, externalId: null, emailAddresses: [],
  }) } },
  getAuth: (req: express.Request) => ({
    userId: req.headers["x-test-user"] ?? null,
    sessionClaims: req.headers["x-test-local-user"]
      ? { userId: req.headers["x-test-local-user"] } : {},
  }),
}));
vi.mock("@workspace/db", async () => ({
  ...await import("../../../../lib/db/src/schema"),
  db: { select: fixtures.select, insert: fixtures.insert },
}));
vi.mock("../middlewares/requireAuth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../middlewares/requireAuth")>();
  const { getAuth } = await import("@clerk/express");
  return {
    ...original,
    requireAuth: original.createRequireAuth(getAuth, {
      findById: async (id) => ({
        id, email: null, firstName: null, lastName: null, profileImageUrl: null,
        createdAt: new Date(), updatedAt: new Date(),
      }),
      insert: async () => undefined,
    }),
  };
});

import farmersRouter from "./farmers";
const app = express();
app.use(express.json());
app.use("/api", farmersRouter);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: "Internal server error" });
});
const farm = {
  id: 7, userId: "local-owner", name: "A farm with an unrelated name",
  location: "Town", bio: null, imageUrl: null, createdAt: new Date("2026-01-01"),
};
const input = { name: "New farm", location: "Town" };

beforeEach(() => {
  vi.resetAllMocks();
  fixtures.rows = [farm];
  fixtures.where.mockReturnValue({ limit: async () => fixtures.rows });
  fixtures.select.mockReturnValue({ from: () => ({ where: fixtures.where }) });
  fixtures.conflict.mockReturnValue({ returning: async () => fixtures.rows });
  fixtures.values.mockReturnValue({ onConflictDoNothing: fixtures.conflict });
  fixtures.insert.mockReturnValue({ values: fixtures.values });
});

describe("farm ownership", () => {
  it.each(["get", "post"] as const)("requires authentication for %s before touching farms", async (method) => {
    const response = await request(app)[method](method === "get" ? "/api/farmers/me" : "/api/farmers").send(input);
    expect(response.status).toBe(401);
    expect(fixtures.select).not.toHaveBeenCalled();
    expect(fixtures.insert).not.toHaveBeenCalled();
  });

  it("resolves me before the ID route and ignores a conflicting custom user-ID claim", async () => {
    const response = await request(app).get("/api/farmers/me?userId=someone-else")
      .set("x-test-user", "clerk-owner").set("x-test-local-user", "local-owner");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: 7, name: farm.name });
    expect(response.body).not.toHaveProperty("userId");
    expect(response.headers["cache-control"]).toBe("private, no-store");
    const query = new PgDialect().sqlToQuery(fixtures.where.mock.calls[0][0]);
    expect(query.sql).toContain('"farmers"."user_id"');
    expect(query.params).toEqual(["clerk-owner"]);
  });

  it.each(["owner-a", "owner-b"])("isolates a native Clerk account: %s", async (owner) => {
    await request(app).get("/api/farmers/me").set("x-test-user", owner);
    expect(new PgDialect().sqlToQuery(fixtures.where.mock.calls[0][0]).params).toEqual([owner]);
  });

  it("returns null for unlinked accounts without listing or claiming legacy farms", async () => {
    fixtures.rows = [];
    const response = await request(app).get("/api/farmers/me").set("x-test-user", "unlinked");
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(fixtures.select).toHaveBeenCalledOnce();
    expect(fixtures.insert).not.toHaveBeenCalled();
  });

  it("assigns new farms to the local user and ignores forged ownership", async () => {
    const response = await request(app).post("/api/farmers")
      .set("x-test-user", "clerk-owner").set("x-test-local-user", "local-owner")
      .send({ ...input, userId: "victim", id: 123 });
    expect(response.status).toBe(201);
    expect(fixtures.values).toHaveBeenCalledWith({ ...input, userId: "clerk-owner" });
    expect(fixtures.conflict).toHaveBeenCalledOnce();
    expect(response.body).not.toHaveProperty("userId");
  });

  it("returns conflict when the unique ownership constraint prevents a duplicate registration", async () => {
    fixtures.rows = [];
    const response = await request(app).post("/api/farmers").set("x-test-user", "owner").send(input);
    expect(response.status).toBe(409);
  });

  it("rejects invalid registrations without inserting", async () => {
    expect((await request(app).post("/api/farmers").set("x-test-user", "owner").send({})).status).toBe(400);
    expect(fixtures.insert).not.toHaveBeenCalled();
  });

  it("does not report a lookup failure as an unlinked account", async () => {
    fixtures.where.mockImplementation(() => { throw new Error("database unavailable"); });
    expect((await request(app).get("/api/farmers/me").set("x-test-user", "owner")).status).toBe(500);
  });
});
