---
name: Shopify commerce requirements
description: Merchant decisions for moving the farm market to hosted checkout.
---

The user no longer wants Shopify and chose “Order now, pay at pickup.” This supersedes their earlier Shopify checkout choice. The business is registered in India, and USD/INR were requested; existing USD prices must not be relabeled as INR.

**Why:** These are the merchant's stated business requirements, not assumptions inferred from the original sample catalog.

**How to apply:** Keep local pickup checkout and historical order records. Do not reactivate Shopify or delete the external store as part of routine maintenance. Do not invent prices, stock, exchange rates, or a new payment provider.

## Order email recipients

The user requested customer order confirmations only, not market-team alerts.

**Why:** The user selected “Customer confirmation only.”

**How to apply:** Customer confirmations need a sender suitable for local pickup orders, since Shopify checkout is no longer used. Do not enable staff alerts or claim delivery before a sender is connected and tested.

## Inventory API compatibility

For Shopify Admin API 2026-04 inventory activation and quantity-setting mutations require the `@idempotent(key: ...)` directive. Quantity writes use `changeFromQuantity`; older examples using `ignoreCompareQuantity` or `compareQuantity` are incompatible.

**Why:** Live schema introspection showed these changes after older mutation examples failed. Blind retries or dropping the compare guard could overwrite merchant stock.

**How to apply:** Inspect the current version's schema before adapting inventory mutations, use a unique idempotency key per intended write, and retain a known prior-quantity guard for opening-stock imports.
