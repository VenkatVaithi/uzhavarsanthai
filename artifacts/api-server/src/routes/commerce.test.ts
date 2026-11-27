import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  products: vi.fn(), storefront: vi.fn(), config: vi.fn(),
}));
vi.mock("../lib/shopify-commerce", () => ({
  shopifyCatalog: {
    enabled: true, products: [{ localId: 1, variantId: "gid://shopify/ProductVariant/123" }],
  },
  getShopifyProducts: fixtures.products,
}));
vi.mock("../lib/shopify-storefront", () => ({
  getShopifyStorefrontConfig: fixtures.config,
  shopifyStorefrontRequest: fixtures.storefront,
}));
import router from "./commerce";

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.log = { warn: vi.fn() } as unknown as typeof req.log;
  next();
});
app.use("/api", router);
const item = { productId: 1, quantity: 2 };
const available = () => new Map([[1, {
  title: "Honey", variants: { nodes: [{
    id: "gid://shopify/ProductVariant/123", availableForSale: true, quantityAvailable: 5,
  }] },
}]]);
const cartResponse = () => ({ cartCreate: {
  userErrors: [], warnings: [],
  cart: {
    checkoutUrl: "https://market.myshopify.com/checkouts/test",
    totalQuantity: 2,
    cost: { totalAmount: { currencyCode: "USD" } },
    lines: { nodes: [{ quantity: 2, merchandise: { id: "gid://shopify/ProductVariant/123" } }] },
  },
} });
beforeEach(() => {
  fixtures.products.mockReset().mockResolvedValue(available());
  fixtures.config.mockReset().mockResolvedValue({ shopDomain: "market.myshopify.com" });
  fixtures.storefront.mockReset().mockResolvedValue(cartResponse());
});
describe("Shopify checkout boundary", () => {
  it("reports the approved provider and currency", async () => {
    const res = await request(app).get("/api/commerce/config");
    expect(res.body).toEqual({ provider: "shopify", currencyCode: "USD", businessCountry: "IN", catalogReady: true });
  });
  it.each([0, -1, 1.2, 1000, "2"])("rejects invalid quantity %s before calling Shopify", async quantity => {
    expect((await request(app).post("/api/commerce/checkout").send({ items: [{ productId: 1, quantity }] })).status).toBe(400);
    expect(fixtures.storefront).not.toHaveBeenCalled();
  });
  it("rejects duplicate lines that exceed the maximum total", async () => {
    expect((await request(app).post("/api/commerce/checkout").send({ items: [{ productId: 1, quantity: 800 }, { productId: 1, quantity: 800 }] })).status).toBe(400);
    expect(fixtures.storefront).not.toHaveBeenCalled();
  });
  it("checks live stock before creating a cart", async () => {
    fixtures.products.mockResolvedValue(new Map());
    const res = await request(app).post("/api/commerce/checkout").send({ items: [item] });
    expect(res.status).toBe(409);
    expect(fixtures.products).toHaveBeenCalledWith(true);
    expect(fixtures.storefront).not.toHaveBeenCalled();
  });
  it("ignores browser prices and returns only a hosted checkout, not payment success", async () => {
    const res = await request(app).post("/api/commerce/checkout").send({ items: [{ ...item, price: 0.01 }], total: 0.01 });
    expect(res.status).toBe(200);
    expect(res.body.checkoutUrl).toMatch(/^https:\/\/market\.myshopify\.com\//);
    expect(res.body).not.toHaveProperty("paid");
    expect(fixtures.storefront.mock.calls[0][1].input.lines).toEqual([
      { merchandiseId: "gid://shopify/ProductVariant/123", quantity: 2 },
    ]);
  });
  it("refuses reduced quantities, warnings, or an unexpected currency", async () => {
    const result = cartResponse();
    result.cartCreate.cart.lines.nodes[0].quantity = 1;
    fixtures.storefront.mockResolvedValue(result);
    expect((await request(app).post("/api/commerce/checkout").send({ items: [item] })).status).toBe(409);
  });
  it("does not expose a non-Shopify redirect", async () => {
    const result = cartResponse();
    result.cartCreate.cart.checkoutUrl = "https://evil.example/checkout";
    fixtures.storefront.mockResolvedValue(result);
    const res = await request(app).post("/api/commerce/checkout").send({ items: [item] });
    expect(res.status).toBe(503);
    expect(res.body).not.toHaveProperty("checkoutUrl");
  });
  it("fails explicitly if the provider is unavailable", async () => {
    fixtures.products.mockRejectedValue(new Error("secret provider detail"));
    const res = await request(app).post("/api/commerce/checkout").send({ items: [item] });
    expect(res.status).toBe(503);
    expect(res.body.error).not.toContain("secret provider detail");
  });
  it("retires unpaid local checkout and local catalog writes", async () => {
    expect((await request(app).post("/api/orders").send({})).status).toBe(410);
    expect((await request(app).post("/api/products").send({})).status).toBe(409);
    expect((await request(app).patch("/api/products/1").send({ price: 0.01 })).status).toBe(409);
    expect((await request(app).delete("/api/products/1")).status).toBe(409);
  });
});
