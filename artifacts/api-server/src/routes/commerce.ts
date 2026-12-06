import { Router } from "express";
import { GetCommerceConfigResponse } from "@workspace/api-zod";

const router = Router();
router.get("/commerce/config", (_req, res): void => {
  res.json(GetCommerceConfigResponse.parse({
    provider: "pay_at_pickup", currencyCode: "USD", businessCountry: "IN",
    catalogReady: true,
  }));
});
// Stale clients must never create external carts after pickup checkout is enabled.
router.post("/commerce/checkout", (_req, res): void => {
  res.status(410).json({ error: "Online checkout is disabled. Place a pay-at-pickup order at /api/orders." });
});
export default router;
