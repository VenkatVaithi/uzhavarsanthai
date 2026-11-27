import mapping from "./shopify-catalog.json";
import { shopifyStorefrontRequest } from "./shopify-storefront";

export const shopifyCatalog = mapping;
export type ShopifyProduct = {
  id: string; title: string; description: string;
  featuredImage: { url: string } | null;
  variants: { nodes: Array<{
    id: string; availableForSale: boolean; quantityAvailable: number | null;
    price: { amount: string; currencyCode: string };
  }> };
};
let cache: { expires: number; products: Map<number, ShopifyProduct> } | undefined;
let pending: Promise<Map<number, ShopifyProduct>> | undefined;

export async function getShopifyProducts(fresh = false): Promise<Map<number, ShopifyProduct>> {
  if (!shopifyCatalog.enabled) throw new Error("Shopify catalog setup is incomplete");
  if (!fresh && cache && cache.expires > Date.now()) return cache.products;
  if (pending && !fresh) return pending;
  const load = async () => {
    const data = await shopifyStorefrontRequest<{ nodes: Array<ShopifyProduct | null> }>(
      `query($ids:[ID!]!) {
        nodes(ids:$ids) { ... on Product {
          id title description featuredImage { url }
          variants(first:1) { nodes { id availableForSale quantityAvailable price { amount currencyCode } } }
        } }
      }`,
      { ids: shopifyCatalog.products.map(p => p.productId) },
    );
    const result = new Map<number, ShopifyProduct>();
    for (const p of data.nodes) {
      if (!p) continue;
      const entry = shopifyCatalog.products.find(m => m.productId === p.id);
      const variant = p.variants.nodes.find(v => v.id === entry?.variantId);
      if (variant && variant.price.currencyCode !== "USD") {
        throw new Error("Shopify store currency no longer matches approved USD catalog prices");
      }
      if (entry && variant && variant.price.currencyCode === "USD"
          && Number.isFinite(Number(variant.price.amount)) && Number(variant.price.amount) >= 0) {
        result.set(entry.localId, p);
      }
    }
    cache = { products: result, expires: Date.now() + 30_000 };
    return result;
  };
  if (fresh) return load();
  pending = load();
  try { return await pending; } finally { pending = undefined; }
}

export async function hydrateShopifyProducts<T extends {
  id: number; name: string; price: string; description: string | null; inStock: boolean; unit: string;
}>(rows: T[]): Promise<T[]> {
  const products = await getShopifyProducts();
  return rows.flatMap(row => {
    const product = products.get(row.id);
    const entry = shopifyCatalog.products.find(m => m.localId === row.id);
    const variant = product?.variants.nodes.find(v => v.id === entry?.variantId);
    if (!product || !variant || !entry) return [];
    return [{
      ...row, name: product.title, price: variant.price.amount,
      description: product.description, unit: entry.unit,
      inStock: variant.availableForSale && (variant.quantityAvailable ?? 0) > 0,
    }];
  });
}
