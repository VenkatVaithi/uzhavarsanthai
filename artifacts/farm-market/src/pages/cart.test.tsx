// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@workspace/api-client-react";
import { CartProvider } from "../context/cart";
import Cart from "./cart";

const checkout = vi.hoisted(() => ({
  mutateAsync: vi.fn(), trackEvent: vi.fn(), refetch: vi.fn(),
  available: true, catalogError: false,
}));
const savedCart = [{
  product: { id: 2, name: "Honey", price: 8, unit: "jar", farmerName: "Test Farm", inStock: true },
  quantity: 2,
}];
vi.mock("@workspace/api-client-react", async importOriginal => ({
  ...await importOriginal<typeof import("@workspace/api-client-react")>(),
  useCreateShopifyCheckout: () => ({ mutateAsync: checkout.mutateAsync, isPending: false }),
  useListProducts: () => ({
    data: checkout.catalogError ? undefined : [{ ...savedCart[0].product, price: 10, inStock: checkout.available }],
    isLoading: false, isFetching: false, isError: checkout.catalogError, refetch: checkout.refetch,
  }),
}));
vi.mock("../lib/analytics", () => ({ trackEvent: checkout.trackEvent }));
beforeEach(() => {
  checkout.mutateAsync.mockReset();
  checkout.trackEvent.mockReset();
  checkout.refetch.mockReset();
  checkout.available = true;
  checkout.catalogError = false;
  localStorage.clear();
  localStorage.setItem("farm-market-cart", JSON.stringify(savedCart));
});
afterEach(cleanup);

async function submit() {
  render(<CartProvider><Cart /></CartProvider>);
  fireEvent.click(screen.getByRole("button", { name: /Continue to checkout/ }));
  fireEvent.change(screen.getByLabelText("Email address (optional)"), { target: { value: "buyer@example.test" } });
  fireEvent.change(screen.getByLabelText("Order notes (optional)"), { target: { value: "Keep my notes" } });
  fireEvent.click(screen.getByRole("button", { name: /Continue to Shopify/ }));
  return screen.findByRole("alert");
}
describe("Shopify checkout", () => {
  it("keeps the cart, email and notes after stock rejection without recording a paid order", async () => {
    checkout.mutateAsync.mockRejectedValue(new ApiError(
      new Response(null, { status: 409 }), { error: "Honey is unavailable." },
      { method: "POST", url: "/api/commerce/checkout" },
    ));
    expect((await submit()).textContent).toBe("Honey is unavailable.");
    expect(checkout.mutateAsync).toHaveBeenCalledWith({ data: {
      email: "buyer@example.test", notes: "Keep my notes", items: [{ productId: 2, quantity: 2 }],
    } });
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual(savedCart);
    expect((screen.getByLabelText("Email address (optional)") as HTMLInputElement).value).toBe("buyer@example.test");
    expect((screen.getByLabelText("Order notes (optional)") as HTMLInputElement).value).toBe("Keep my notes");
    expect(checkout.trackEvent).not.toHaveBeenCalledWith("order_placed", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "Your Cart" })).toBeTruthy();
  });
  it("uses a useful network error and retains the saved cart", async () => {
    checkout.mutateAsync.mockRejectedValue(new Error("Failed to fetch"));
    expect((await submit()).textContent).toContain("Your cart has been kept");
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual(savedCart);
  });
  it("blocks a saved item that Shopify now marks unavailable", () => {
    checkout.available = false;
    render(<CartProvider><Cart /></CartProvider>);
    expect((screen.getByRole("button", { name: /Continue to checkout/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Out of stock")).toBeTruthy();
    expect(checkout.mutateAsync).not.toHaveBeenCalled();
  });
  it("blocks checkout while the live catalog is unavailable instead of trusting saved prices", () => {
    checkout.catalogError = true;
    render(<CartProvider><Cart /></CartProvider>);
    expect((screen.getByRole("button", { name: /Continue to checkout/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Your saved cart is safe");
  });
  it("uses the current Shopify subtotal instead of the saved price", () => {
    render(<CartProvider><Cart /></CartProvider>);
    expect(screen.getByText("$20.00 USD", { selector: "p.text-3xl" })).toBeTruthy();
  });
});
