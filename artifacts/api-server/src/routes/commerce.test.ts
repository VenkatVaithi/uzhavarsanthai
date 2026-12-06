import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import router from "./commerce";

const app = express();
app.use(express.json());
app.use("/api", router);

describe("Pay-at-pickup commerce", () => {
  it("reports local pickup rather than an external payment provider", async () => {
    const res = await request(app).get("/api/commerce/config");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      provider: "pay_at_pickup", currencyCode: "USD", businessCountry: "IN", catalogReady: true,
    });
  });
  it("retires hosted checkout without returning a payment URL", async () => {
    const res = await request(app).post("/api/commerce/checkout").send({});
    expect(res.status).toBe(410);
    expect(res.body).not.toHaveProperty("checkoutUrl");
  });
  it("does not intercept order creation or authorized catalog routes", async () => {
    expect((await request(app).post("/api/orders").send({})).status).toBe(404);
    expect((await request(app).post("/api/products").send({})).status).toBe(404);
  });
});
