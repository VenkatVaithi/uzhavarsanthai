// @vitest-environment jsdom
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Layout } from "../components/layout";
import { CartProvider, useCart, type CartItem } from "./cart";

const clerk = vi.hoisted(() => ({
  signedIn: false,
  signOut: vi.fn().mockResolvedValue(undefined),
}));

// Stub only the SDK boundary: use the real cart, storage, layout, and router.
// Account transitions are driven explicitly, not by live OAuth or API calls.
vi.mock("@clerk/react", () => ({
  useUser: () => ({
    isSignedIn: clerk.signedIn,
    user: clerk.signedIn ? { id: "buyer-fixture", firstName: "Buyer" } : null,
  }),
  useClerk: () => ({ signOut: clerk.signOut }),
}));

const storageKey = "farm-market-cart";
const savedItems: CartItem[] = [
  {
    product: {
      id: 11, name: "Carrots", price: 2.75, unit: "bunch",
      farmerId: 1, categoryId: 1, inStock: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    quantity: 3,
  },
  {
    product: {
      id: 22, name: "Apples", price: 4.5, unit: "kg",
      farmerId: 2, categoryId: 1, inStock: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    quantity: 2,
  },
];

function CartSnapshot() {
  const { items, totalItems, totalPrice } = useCart();
  return (
    <>
      <output aria-label="Cart items">{JSON.stringify(items)}</output>
      <output aria-label="Cart quantity">{totalItems}</output>
      <output aria-label="Cart total">{totalPrice.toFixed(2)}</output>
    </>
  );
}

function ShopperSession() {
  return (
    <StrictMode>
      <CartProvider>
        <Layout><CartSnapshot /></Layout>
      </CartProvider>
    </StrictMode>
  );
}

function expectCartIntact() {
  const items: CartItem[] = JSON.parse(screen.getByLabelText("Cart items").textContent!);
  expect(items).toEqual(savedItems);
  expect(items).toHaveLength(2);
  expect(new Set(items.map(({ product }) => product.id)).size).toBe(2);
  expect(screen.getByLabelText("Cart quantity").textContent).toBe("5");
  expect(screen.getByLabelText("Cart total").textContent).toBe("17.25");
  // Check the layout's real cart badge as well as the context consumer.
  const cartLink = document.querySelector('header a[href="/cart"]');
  expect(cartLink).not.toBeNull();
  expect(cartLink!.textContent).toBe("5");
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(savedItems);
}

function expectAccountState(signedIn: boolean) {
  expect(screen.queryByRole("button", { name: "Buyer" }) !== null).toBe(signedIn);
  expect(screen.queryByRole("link", { name: "Log in" }) !== null).toBe(!signedIn);
}

describe("browser-local cart across account changes", () => {
  beforeEach(() => {
    clerk.signedIn = false;
    localStorage.clear();
    localStorage.setItem(storageKey, JSON.stringify(savedItems));
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each([
    { initial: false, next: true, transition: "sign-in" },
    { initial: true, next: false, transition: "sign-out" },
  ])("preserves seeded quantities and totals through $transition and remounts", ({ initial, next }) => {
    clerk.signedIn = initial;
    const view = render(<ShopperSession />);
    expectAccountState(initial);
    expectCartIntact();

    clerk.signedIn = next;
    view.rerender(<ShopperSession />);
    expectAccountState(next);
    expectCartIntact();
    expect(clerk.signOut).not.toHaveBeenCalled();

    view.unmount();
    const remounted = render(<ShopperSession />);
    expectAccountState(next);
    expectCartIntact();

    // A second reload must not append the same saved products again.
    remounted.unmount();
    render(<ShopperSession />);
    expectCartIntact();
  });

  it.each(["desktop", "mobile"])("does not clear the cart in the app-owned %s sign-out callback", async (menu) => {
    clerk.signedIn = true;
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const removes = vi.spyOn(Storage.prototype, "removeItem");
    const clears = vi.spyOn(Storage.prototype, "clear");
    const view = render(<ShopperSession />);
    expectCartIntact();

    fireEvent.click(screen.getByRole("button", { name: menu === "desktop" ? "Buyer" : "" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(clerk.signOut).toHaveBeenCalledExactlyOnceWith({ redirectUrl: "/" });
    await clerk.signOut.mock.results[0].value;
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    // The callback itself must preserve storage even before Clerk updates.
    expectCartIntact();

    clerk.signedIn = false;
    view.rerender(<ShopperSession />);
    expectAccountState(false);
    expectCartIntact();
    view.unmount();
    render(<ShopperSession />);
    expectAccountState(false);
    expectCartIntact();

    expect(clears).not.toHaveBeenCalled();
    expect(removes).not.toHaveBeenCalledWith(storageKey);
    const cartWrites = writes.mock.calls.filter(([key]) => key === storageKey);
    expect(cartWrites.length).toBeGreaterThan(0);
    for (const [, value] of cartWrites) {
      // Also catch transient clearing or duplication hidden by later writes.
      expect(JSON.parse(value)).toEqual(savedItems);
    }
  });
});
