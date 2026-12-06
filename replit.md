# Farmers Market

A marketplace website where farmers list and sell fresh produce, dairy, meats, honey, and handmade goods directly to local buyers.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 8080)
- `pnpm --filter @workspace/farm-market run dev` — run the frontend (Vite)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/db run test` — real PostgreSQL order-status migration tests using temporary tables
- Required env: `DATABASE_URL` — Postgres connection string
- Authentication uses Replit-managed Clerk. Clerk keys are provisioned as workspace secrets.
- Production requires `VITE_CLERK_PROXY_URL=/api/__clerk`; the frontend build fails fast if the Clerk proxy path is missing.

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- Frontend: React + Vite, Tailwind CSS, Framer Motion, wouter, React Query
- API: Express 5
- Auth: Clerk for Google/account login and cookie-based web sessions
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod, `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `lib/api-spec/openapi.yaml` — API contract (source of truth)
- `lib/db/src/schema/` — Drizzle DB schema (farmers, categories, products, orders, order_items)
- `artifacts/api-server/src/routes/` — Express route handlers
- `artifacts/farm-market/src/pages/` — React pages
- `artifacts/farm-market/src/context/cart.tsx` — Cart state (local, persisted to localStorage)
- `artifacts/farm-market/src/components/layout.tsx` — Nav + footer wrapper
- `lib/api-client-react/src/generated/` — Generated React Query hooks (do not edit)
- `lib/api-zod/src/generated/` — Generated Zod schemas for server validation (do not edit)

## Architecture decisions

- OpenAPI-first: all API contracts defined in `lib/api-spec/openapi.yaml`, hooks and Zod schemas generated from it
- Cart is browser-local (localStorage). Checkout saves an unpaid local order for payment at pickup, validating current local listing prices and availability.
- Featured products are a boolean flag on each product, served via `/api/products/featured`
- The API calculates new pickup order totals from current local listing prices. Existing orders retain their historical totals; no online payment or shipping is collected.
- Clerk's authenticated subject identifies native local accounts. Never resolve account ownership from a custom session `userId` or email match. A legacy account is usable only when Clerk's server-fetched `externalId` names that existing local ID and its verified primary email matches the local account email; conflicting native/legacy records fail closed. `externalId` must be assigned only through a trusted migration/operator process after verifying prior ownership, never from user input or unsafe metadata. Order-management grants use server-managed Clerk public metadata (see below).
- Each local user can own one farm. `/api/farmers/me` resolves that relationship through the existing Clerk bridge; registration assigns ownership server-side.
- Existing farms remain unclaimed (nullable owner), not matched by name or email. After verifying ownership outside the app, an operator can assign `farmers.user_id` to the verified local `users.id`. Never accept an unverified self-claim or overwrite an existing owner. This link does not grant order-management permissions.
- `pnpm --filter @workspace/db run setup` runs after task merges: it applies the additive ownership migration before the normal full-schema push on existing databases, and bootstraps all tables first on empty databases. For existing production databases, run `pnpm --filter @workspace/db run migrate:farmer-ownership` against the intended environment before releasing the updated server; it preserves all farm records and allows multiple unclaimed farms.
- Orders are authorized by nullable `orders.buyer_user_id`, not contact email. Signed-in checkout assigns the resolved local ID server-side; guest checkout leaves it null. Existing orders remain unclaimed: do not backfill ownership by matching email. Before releasing this server against an existing production database, apply `pnpm --filter @workspace/db run migrate:order-ownership` in that environment. The post-merge setup runs it automatically in development.
- Zod is imported as `"zod"` (not `"zod/v4"`) in the API server for compatibility

## Product

- Farmers can be browsed and their profile pages show all their products
- Products can be filtered by category, farmer, and searched by name
- Cart persists across page refreshes and failed submissions; it clears only after a successful order save. Checkout requires buyer name and valid contact email.
- Local order history is available at `/orders` for account-owned orders. Guest orders show an immediate receipt; contact email alone does not authorize history access.
- Homepage shows market stats (live from DB), featured products, and CTAs

## Order-management access

- Development setup runs `migrate:order-status` before other migrations or schema push on existing databases. It locks orders briefly (5-second lock wait limit), inspects existing statuses, and installs the validated `orders_status_supported` check without changing order rows. Supported values remain `pending`, `confirmed`, `shipped`, `delivered`, `cancelled`; API transition rules are unchanged.
- If that preflight stops, its error includes unsupported values, counts, and up to ten sample order IDs per value. Review original fulfillment evidence with a trusted operator and explicitly authorize any correction before rerunning setup; never guess replacements. A lock timeout instead means retry setup during a quieter period.
- `migrate:order-status` is a development-only helper. Managed production schema changes use Replit's normal Publish schema diff, not this script or startup DDL. A production constraint failure must be investigated without silently rewriting historical statuses.

- `PATCH /api/orders/:id` requires Clerk authentication and a local account.
- Grant access using the user's **public metadata** in the appropriate Clerk environment: `{"role":"admin"}` for an administrator, or `{"role":"farmer","farmerId":123}` for a farmer linked to the existing numeric farm ID. Preserve unrelated metadata. Do not use user-editable unsafe metadata.
- No role is granted automatically when signing up or registering a farm. Accounts without a management grant, including buyers, cannot update order statuses.
- Grants are fetched from Clerk on each update so revocation does not wait for session refresh. A failed permission lookup does not permit an update.
- A farmer may update only non-empty orders containing exclusively their farm's products. Mixed-farm orders require an administrator because the current status belongs to the entire order, not to individual farms.

## Verified order-history recovery

- Recovery is a trusted **administrator-only support interface** at `/support/order-recovery`, not shopper self-service or farm linking. The administrator's desktop/mobile navigation links to it; the server checks current grants on access, audit lookup, and assignment. Before release against an existing database, run `pnpm --filter @workspace/db run migrate:order-recovery` in the intended environment (after `migrate:order-ownership`). Development post-merge setup includes both migrations. No orders are backfilled.
- First verify purchase ownership independently of the contact email: inspect an authentic receipt against the original sale or reconcile an independently verified payment record. Knowing an order ID, contact email, buyer name, or order contents alone is **not** proof. Verify the shopper's control of the destination account separately, using their authenticated account and the trusted Clerk-to-local identity bridge. Do not derive the destination from matching email addresses.
- Keep the verification decision and independent purchase/account evidence in a restricted support case. Record only its reference in this API; never send receipt secrets, payment details, or personal information in `evidenceReference`. The API records the operator's attestation; it cannot itself validate a receipt held outside the app.
- After completing those checks, an authenticated administrator with freshly fetched server-managed Clerk `{"role":"admin"}` metadata calls `POST /api/orders/42/ownership` with JSON such as `{"buyerUserId":"verified-local-account-id","verificationMethod":"receipt_verified","evidenceReference":"support/case-123"}`. The only other method is `payment_record_verified`. Use the **local** `users.id` returned by the trusted identity bridge (which can differ from the Clerk ID for migrated accounts). Farmers and shoppers cannot call this operation; body/query roles confer no access.
- One request assigns one unclaimed order to one existing local account and saves an audit record in the same transaction. A missing order/account returns 404; existing ownership, repeat requests (even to the same buyer), prior recovery after account deletion, or a conflicting assignment return 409. Never overwrite ownership or retry conflicts with a different account without investigating.
- In the support screen, look up exactly one order ID, enter the independently verified local account ID, choose receipt or payment verification, and provide only the restricted case reference. Acknowledge the purchase and destination-account checks separately. Review the exact order, account, method, and case in the confirmation before assigning; cancelling does not send an assignment. Never paste receipt secrets, payment details, or personal information into the reference.
- `GET /api/orders/:id/ownership` is a restricted administrator audit lookup returning current local owner and any prior recovery (or null). It includes original destination, local/Clerk operator IDs, method, reference, and timestamp, even if the recovered account was later deleted. An order can be owned without a recovery record; that still forbids recovery. A missing order returns 404. Farmers/shoppers receive 403, signed-out requests receive 401, and all support responses are private/no-store. There is no bulk audit listing or public evidence endpoint.
- A 403 means stop: administrator permission is absent or revoked. For 404, recheck the original order and separately verified local account; do not guess another account. For 409, stop and refresh the restricted audit lookup before investigating the case. After an interrupted/uncertain submission, look up the audit before any manual retry; the server never treats a repeated assignment as a success.
- The recovery response contains the audit ID, order ID, destination account, server-derived local/Clerk operator IDs, method, case reference, and server timestamp. Evidence is not included in shopper order responses. There is no recovery-edit/delete API; audit records survive account deletion and prevent deletion of the associated order. Restrict direct database access to trusted operators.
- Once recovered, the shopper's normal `/orders` list and detail pages use the assigned account ID. Reload them to see recovered history. No email-based bulk recovery or public unclaimed-order search is provided.

## Farm and product write access

Local product POST/PATCH/DELETE handlers are active with the authorization rules below. Catalog reads do not contact Shopify.

- Farm registration keeps the existing signed-in, one-farm-per-local-account flow; the server assigns ownership.
- Farm profile updates/deletes and product creation/updates/deletes require a local account. The linked farm owner may manage their own profile and listings; a freshly fetched server-managed Clerk `{"role":"admin"}` grant permits management of all farms, including unclaimed farms.
- Catalog ownership and order-management grants are intentionally separate: registering a farm does not grant order-management access, and an order-management `farmerId` grant does not claim a farm. This preserves the verified operator-linking process for legacy farms.
- Product changes are authorized against the product's stored farm, not a submitted farm ID. These write endpoints cannot transfer farm ownership or move products between farms.
- Listings with order history cannot be deleted: `DELETE /api/products/:id` returns 409 and directs the owner to mark the listing `inStock: false` through the existing PATCH endpoint. Farm deletion likewise returns 409 if any of its listings have history, leaving the farm and all listings intact. Unordered listings/farms remain deletable. Preserve the order-item foreign key: order details and fulfillment authorization depend on the original listing and farm. Out-of-stock listings remain visible; this is not a hidden/archive feature.

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Pay-at-pickup checkout

- The merchant no longer wants Shopify and chose “Order now, pay at pickup.” The application uses local catalog and order data; the Shopify store, integration, and historical mappings have not been deleted.
- `POST /api/orders` saves a pending unpaid order and its items atomically. Browser-supplied prices are ignored. Quantities must be whole selling units from 1 to 999.
- `POST /api/commerce/checkout` returns 410 so stale clients cannot create external carts. `/api/commerce/config` reports `pay_at_pickup`.
- Keep existing USD prices; never silently relabel amounts as INR or invent inventory. The local catalog tracks availability as a boolean, not numeric stock.
- Only customer confirmation emails were requested, not staff alerts. No email sender is connected for local pickup orders; do not claim automatic emails are sent.
- Old Shopify import helpers are inactive historical tooling. Do not run them or re-enable hosted checkout without an explicit request.

- Pickup checkout requires a client-generated UUIDv4 `checkoutAttemptKey`. A buyer-scoped (or guest bearer-attempt) hash is reserved in `order_checkout_attempts`, and its original receipt commits with the order/items. Identical retries return that snapshot; changed inputs return 409. Failed transactions release the attempt. The new table is additive and is created by normal schema setup/push; historical orders are unchanged.
- The browser persists per-account/guest attempt keys indexed by a digest of the exact purchase details, without storing contact fields in the recovery record. An interrupted submission retains its key across reloads and can replay despite catalog changes. Changed details get a different key; a confirmed receipt clears its key and cart and refreshes order history. Browser storage failure blocks sending an unrecoverable new purchase.

## Gotchas

- Use `"zod"` import (not `"zod/v4"`) in api-server routes — the `zod/v4` subpath isn't available in the server build
- After changing `lib/api-spec/openapi.yaml`, run `pnpm --filter @workspace/api-spec run codegen` before touching frontend code
- Run `pnpm run typecheck:libs` after any lib change before leaf artifact typechecks

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
