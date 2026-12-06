import type { OrderInput } from "@workspace/api-client-react";

type Purchase = Omit<OrderInput, "checkoutAttemptKey">;
const prefix = "farm-market-checkout-attempts:";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const storageKey = (scope: string) => `${prefix}${encodeURIComponent(scope)}`;
export class CheckoutRecoveryError extends Error {}

function read(scope: string): Record<string, string> {
  let saved: string | null;
  try { saved = localStorage.getItem(storageKey(scope)); }
  catch { throw new CheckoutRecoveryError("We couldn't read checkout recovery data. No order was sent. Enable browser storage and try again."); }
  if (saved === null) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(saved); }
  catch { throw new CheckoutRecoveryError("Saved checkout recovery data is damaged. Contact the market to check your order before trying again."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.entries(parsed).some(([fingerprint, key]) =>
        !/^[a-f0-9]{64}$/.test(fingerprint) || typeof key !== "string" || !uuid.test(key))) {
    throw new CheckoutRecoveryError("Saved checkout recovery data is damaged. Do not retry with a new attempt; contact the market to check your order.");
  }
  return parsed as Record<string, string>;
}

export function hasSavedCheckoutAttempt(scope: string) {
  // Even malformed data must allow reaching the form to show the recovery
  // error; it must never be silently replaced with a fresh purchase key.
  return localStorage.getItem(storageKey(scope)) !== null;
}

export async function prepareCheckoutAttempt(scope: string, purchase: Purchase, allowNew: boolean) {
  // Store only a digest and a random capability, not contact details. Include
  // every submitted field in a deterministic order, independent of live prices.
  const canonical = JSON.stringify({
    buyerName: purchase.buyerName, buyerEmail: purchase.buyerEmail,
    notes: purchase.notes, items: purchase.items.map(i => ({ productId: i.productId, quantity: i.quantity })),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const saved = read(scope);
  if (saved[fingerprint]) return { fingerprint, key: saved[fingerprint] };
  if (!allowNew) throw new CheckoutRecoveryError("Please remove unavailable items or correct their quantities before checkout. Only an existing attempt can be retried while the catalog is unavailable.");
  const key = crypto.randomUUID();
  saved[fingerprint] = key;
  // Persist before sending. If storage fails, do not risk an unrecoverable order.
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify(saved));
  } catch {
    throw new CheckoutRecoveryError("We couldn't save checkout recovery data in this browser. No order was sent. Enable browser storage and try again.");
  }
  return { fingerprint, key };
}

export function finishCheckoutAttempt(scope: string, fingerprint: string) {
  const saved = read(scope);
  delete saved[fingerprint];
  if (Object.keys(saved).length) localStorage.setItem(storageKey(scope), JSON.stringify(saved));
  else localStorage.removeItem(storageKey(scope));
}
