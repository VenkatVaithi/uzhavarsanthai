import { Router } from "express";
import { z } from "zod";
import { CreateShopifyCheckoutBody, GetCommerceConfigResponse, CreateShopifyCheckoutResponse } from "@workspace/api-zod";
import { getShopifyProducts, shopifyCatalog } from "../lib/shopify-commerce";
import { getShopifyStorefrontConfig, shopifyStorefrontRequest } from "../lib/shopify-storefront";

const router = Router();
// Preserve the legacy read routes and stored receipts, but never let callers
// bypass Shopify's stock enforcement by submitting new local orders/listings.
router.post("/orders", (_req, res): void => {
  res.status(410).json({ error: "New orders must use Shopify checkout at /api/commerce/checkout. Historical orders remain available." });
});
const shopifyManaged = (_req: unknown, res: import("express").Response): void => {
  res.status(409).json({ error: "Product prices, listings, and inventory are now managed by the market business in Shopify." });
};
router.post("/products", shopifyManaged);
router.patch("/products/:id", shopifyManaged);
router.delete("/products/:id", shopifyManaged);
router.get("/commerce/config", (_req, res): void => {
  res.json(GetCommerceConfigResponse.parse({
    provider: "shopify", currencyCode: "USD", businessCountry: "IN",
    catalogReady: shopifyCatalog.enabled,
  }));
});
// Do not coerce fractional/oversized quantities, or trust browser prices.
const strictItems = z.array(z.object({
  productId: z.number().int().positive().max(2147483647),
  quantity: z.number().int().min(1).max(999),
})).min(1).max(100);

router.post("/commerce/checkout", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "private, no-store");
  const body = CreateShopifyCheckoutBody.safeParse(req.body);
  if (!body.success || !strictItems.safeParse(req.body?.items).success) {
    res.status(400).json({ error: "Use whole selling units between 1 and 999, and a valid email address." });
    return;
  }
  try {
    const quantities = new Map<number, number>();
    for (const item of body.data.items) {
      const quantity = (quantities.get(item.productId) ?? 0) + item.quantity;
      if (quantity > 999) {
        res.status(400).json({ error: "Too many units of one product." });
        return;
      }
      quantities.set(item.productId, quantity);
    }
    const current = await getShopifyProducts(true);
    const lines: Array<{ merchandiseId: string; quantity: number }> = [];
    for (const [id, quantity] of quantities) {
      const mapped = shopifyCatalog.products.find(p => p.localId === id);
      const product = current.get(id);
      const variant = product?.variants.nodes.find(v => v.id === mapped?.variantId);
      if (!variant || !variant.availableForSale || (variant.quantityAvailable ?? 0) < quantity) {
        res.status(409).json({ error: `${product?.title ?? "A cart item"} is unavailable or has insufficient stock. Your cart has been kept.` });
        return;
      }
      lines.push({ merchandiseId: variant.id, quantity });
    }
    const result = await shopifyStorefrontRequest<{
      cartCreate: {
        cart: { checkoutUrl: string; totalQuantity: number; cost: { totalAmount: { currencyCode: string } }; lines: { nodes: Array<{ quantity: number; merchandise: { id?: string } }> } } | null;
        userErrors: Array<{ message: string }>;
        warnings?: Array<{ code: string; message: string }>;
      };
    }>(`mutation($input:CartInput!) {
      cartCreate(input:$input) {
        cart { checkoutUrl totalQuantity cost { totalAmount { currencyCode } }
          lines(first:100) { nodes { quantity merchandise { ... on ProductVariant { id } } } }
        }
        userErrors { message } warnings { code message }
      }
    }`, { input: {
      lines, note: body.data.notes,
      ...(body.data.email ? { buyerIdentity: { email: body.data.email } } : {}),
    } });
    const { cart, userErrors, warnings } = result.cartCreate;
    if (userErrors.length || warnings?.length || !cart
        || cart.cost.totalAmount.currencyCode !== "USD"
        || cart.lines.nodes.length !== lines.length
        || lines.some(l => !cart.lines.nodes.some(n => n.merchandise.id === l.merchandiseId && n.quantity === l.quantity))) {
      res.status(409).json({ error: "Shopify could not keep every requested item and quantity. Please refresh your cart and try again." });
      return;
    }
    const url = new URL(cart.checkoutUrl);
    const { shopDomain } = await getShopifyStorefrontConfig();
    if (url.protocol !== "https:" || url.hostname !== shopDomain) {
      throw new Error("Shopify returned an unexpected checkout host");
    }
    // Explicitly opt in only for unclaimed/dev stores; production never
    // silently bypasses the merchant's storefront password.
    if (process.env.NODE_ENV !== "production") url.searchParams.set("channel", "online_store");
    res.json(CreateShopifyCheckoutResponse.parse({
      checkoutUrl: url.toString(), currencyCode: "USD",
    }));
  } catch {
    req.log.warn("Shopify checkout could not be created");
    res.status(503).json({ error: "Secure checkout is temporarily unavailable. Your cart has been kept. Please try again." });
  }
});
export default router;
