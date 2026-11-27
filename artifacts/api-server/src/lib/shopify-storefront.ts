// Server-only re-export lives inside this package's TypeScript root.
// Canonical connection and buyer Storefront implementation is bundled as JS.
export { getShopifyStorefrontConfig, shopifyStorefrontRequest } from "./shopifyStorefrontClient";
