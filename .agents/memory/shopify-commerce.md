---
name: Shopify commerce requirements
description: Merchant decisions for moving the farm market to hosted checkout.
---

The user chose “Move checkout to Shopify,” “Use existing farm market products,” and “One market business account.” The market business is registered in India. The requested currencies are “USD, INR.” For the initial import, they explicitly chose “Keep existing USD prices” and “Unavailable until stock is entered.”

**Why:** These are the merchant's stated business requirements, not assumptions inferred from the original sample catalog.

**How to apply:** Preserve historical local orders when integrating Shopify. Import with existing USD prices and zero tracked inventory; never reset established inventory on an import rerun. Do not assume selecting India authorizes relabeling dollar amounts as rupees, setting exchange rates, changing shipping rates, or activating a live payment provider. USD/INR acceptance depends on the merchant's actual Shopify and gateway configuration.

## Inventory API compatibility

For Shopify Admin API 2026-04 inventory activation and quantity-setting mutations require the `@idempotent(key: ...)` directive. Quantity writes use `changeFromQuantity`; older examples using `ignoreCompareQuantity` or `compareQuantity` are incompatible.

**Why:** Live schema introspection showed these changes after older mutation examples failed. Blind retries or dropping the compare guard could overwrite merchant stock.

**How to apply:** Inspect the current version's schema before adapting inventory mutations, use a unique idempotency key per intended write, and retain a known prior-quantity guard for opening-stock imports.
