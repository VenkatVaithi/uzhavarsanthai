// Explicit one-time catalog setup. Every Admin call goes through the canonical
// proxy helper. Re-runs never reset the inventory of an existing Shopify product.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = `${root}artifacts/api-server/src/lib/shopify-catalog.json`;
function admin(query, variables = {}) {
  const output = execFileSync("node", [
    `${root}shopify-admin-api.mjs`, JSON.stringify({ query, variables }),
  ], { encoding: "utf8", timeout: 45_000 });
  const result = JSON.parse(output);
  if (result.errors?.length) throw new Error(JSON.stringify(result.errors));
  return result.data;
}
const config = admin(`query {
  shop { currencyCode }
  locations(first:1) { nodes { id } }
  publications(first:20) { nodes { id name } }
}`);
if (config.shop.currencyCode !== "USD") {
  throw new Error("Catalog approved in USD only. Refusing to change prices in a different store currency.");
}
const location = config.locations.nodes[0];
const publication = config.publications.nodes.find(p => /replit/i.test(p.name));
if (!location || !publication) {
  throw new Error("Shopify location or Replit Sales Channel publication is not provisioned.");
}
const response = await fetch("http://localhost:80/api/products");
if (!response.ok) throw new Error("Cannot read the existing market catalog.");
const products = await response.json();
const state = existsSync(target)
  ? JSON.parse(readFileSync(target, "utf8"))
  : { enabled: false, currencyCode: "USD", businessCountry: "IN", products: [] };
for (const product of products) {
  if (state.products.some(p => p.localId === product.id && p.initialized)) continue;
  const handle = `farm-market-${product.id}`;
  let mapped = state.products.find(p => p.localId === product.id);
  const found = admin(`query($query:String!) {
    products(first:1,query:$query) { nodes { id handle variants(first:1) { nodes { id inventoryItem { id } } } } }
  }`, { query: `handle:${handle}` }).products.nodes[0];
  if (found && !mapped) {
    throw new Error(`Handle ${handle} already exists without a local import checkpoint; inspect before importing.`);
  }
  let shopProduct = found;
  if (!shopProduct) {
    shopProduct = admin(`mutation($product:ProductCreateInput!) {
      productCreate(product:$product) {
        product { id handle variants(first:1) { nodes { id inventoryItem { id } } } }
        userErrors { field message }
      }
    }`, { product: {
      title: product.name,
      handle,
      descriptionHtml: `<p>${(product.description || "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p><p>Sold per ${product.unit.replaceAll("<", "&lt;")}.</p>`,
      vendor: product.farmerName || "Farm Market",
      productType: product.categoryName || "Farm products",
      status: "ACTIVE",
    } }).productCreate.product;
    mapped = {
      localId: product.id, productId: shopProduct.id,
      variantId: shopProduct.variants.nodes[0].id, handle,
      unit: product.unit, initialized: false,
    };
    state.products.push(mapped);
    writeFileSync(target, `${JSON.stringify(state, null, 2)}\n`);
  }
  const variant = shopProduct.variants.nodes[0];
  admin(`mutation($productId:ID!,$variants:[ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId:$productId,variants:$variants) {
      productVariants { id price } userErrors { field message }
    }
  }`, { productId: shopProduct.id, variants: [{
    id: variant.id, price: String(product.price), inventoryPolicy: "DENY",
  }] });
  admin(`mutation($id:ID!,$input:InventoryItemInput!) {
    inventoryItemUpdate(id:$id,input:$input) { inventoryItem { id tracked } userErrors { field message } }
  }`, { id: variant.inventoryItem.id, input: { tracked: true, sku: `FM-${product.id}` } });
  admin(`mutation($item:ID!,$location:ID!,$key:String!) {
    inventoryActivate(inventoryItemId:$item,locationId:$location) @idempotent(key:$key) {
      inventoryLevel { id } userErrors { field message }
    }
  }`, { item: variant.inventoryItem.id, location: location.id, key: randomUUID() });
  admin(`mutation($input:InventorySetQuantitiesInput!,$key:String!) {
    inventorySetQuantities(input:$input) @idempotent(key:$key) { inventoryAdjustmentGroup { id } userErrors { field message } }
  }`, { input: {
    name: "available", reason: "correction",
    quantities: [{ inventoryItemId: variant.inventoryItem.id, locationId: location.id, quantity: 0, changeFromQuantity: 0 }],
  }, key: randomUUID() });
  admin(`mutation($id:ID!,$input:[PublicationInput!]!) {
    publishablePublish(id:$id,input:$input) {
      publishable { publishedOnPublication(publicationId:"${publication.id}") }
      userErrors { field message }
    }
  }`, { id: shopProduct.id, input: [{ publicationId: publication.id }] });
  mapped.initialized = true;
  writeFileSync(target, `${JSON.stringify(state, null, 2)}\n`);
  console.log(`Imported ${product.name}: USD ${product.price}; stock 0.`);
}
state.enabled = true;
writeFileSync(target, `${JSON.stringify(state, null, 2)}\n`);
console.log(`Catalog ready: ${state.products.length} products. No payment settings or shipping rates changed.`);
