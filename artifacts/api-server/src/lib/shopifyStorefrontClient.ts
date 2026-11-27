// Server-only buyer API client. The connector's Admin credentials never leave
// the connection service; extract only its Storefront-facing settings.
const API_VERSION = "2026-04";
type Config = { shopDomain: string; storefrontAccessToken: string };
let configCache: { value: Config; expiresAt: number } | undefined;

export async function getShopifyStorefrontConfig(forceRefresh = false): Promise<Config> {
  if (!forceRefresh && configCache && configCache.expiresAt > Date.now()) {
    return configCache.value;
  }
  const hostname = process.env.REPLIT_CONNECTORS_HOSTNAME;
  const token = process.env.REPL_IDENTITY
    ? `repl ${process.env.REPL_IDENTITY}`
    : process.env.WEB_REPL_RENEWAL
      ? `depl ${process.env.WEB_REPL_RENEWAL}` : null;
  if (!hostname || !token) throw new Error("Shopify connection environment is unavailable");
  const url = new URL(`${hostname.startsWith("localhost") ? "http" : "https"}://${hostname}/api/v2/connection`);
  url.searchParams.set("include_secrets", "true");
  url.searchParams.set("connector_names", "shopify-store");
  url.searchParams.set("refresh_policy", "none");
  const response = await fetch(url, {
    headers: { Accept: "application/json", X_REPLIT_TOKEN: token },
    cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Shopify connection unavailable (${response.status})`);
  const data = await response.json() as {
    items?: Array<{ settings?: { shop_domain?: string; storefront_access_token?: string } }>;
  };
  const settings = data.items?.[0]?.settings;
  if (!settings?.shop_domain || !settings.storefront_access_token) {
    throw new Error("Shopify Store integration is missing Storefront settings");
  }
  const value = { shopDomain: settings.shop_domain, storefrontAccessToken: settings.storefront_access_token };
  configCache = { value, expiresAt: Date.now() + 60_000 };
  return value;
}

export async function shopifyStorefrontRequest<T>(
  query: string, variables?: Record<string, unknown>,
  options: { retryOnUnauthorized?: boolean } = {},
): Promise<T> {
  const config = await getShopifyStorefrontConfig();
  const response = await fetch(`https://${config.shopDomain}/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Storefront-Access-Token": config.storefrontAccessToken,
    },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(10_000),
  });
  if (options.retryOnUnauthorized !== false && [401, 403].includes(response.status)) {
    await getShopifyStorefrontConfig(true);
    return shopifyStorefrontRequest<T>(query, variables, { retryOnUnauthorized: false });
  }
  const result = await response.json() as { data?: T; errors?: unknown[] };
  if (!response.ok || result.errors?.length || !result.data) {
    throw new Error(`Shopify Storefront request failed (${response.status})`);
  }
  return result.data;
}
