// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@workspace/api-client-react";
import { webcrypto } from "node:crypto";
import { CartProvider } from "../context/cart";
import Cart from "./cart";

const checkout = vi.hoisted(() => ({
  mutateAsync: vi.fn(), trackEvent: vi.fn(), refetch: vi.fn(),
  available: true, catalogError: false,
  userId: null as string | null,
  invalidateQueries: vi.fn(),
}));
const savedCart = [{
  product: { id: 2, name: "Honey", price: 8, unit: "jar", farmerName: "Test Farm", inStock: true },
  quantity: 2,
}];
vi.mock("@workspace/api-client-react", async importOriginal => ({
  ...await importOriginal<typeof import("@workspace/api-client-react")>(),
  useCreateOrder: () => ({ mutateAsync: checkout.mutateAsync, isPending: false }),
  useListProducts: () => ({
    data: checkout.catalogError ? undefined : [{ ...savedCart[0].product, price: 10, inStock: checkout.available }],
    isLoading: false, isFetching: false, isError: checkout.catalogError, refetch: checkout.refetch,
  }),
}));
vi.mock("../lib/analytics", () => ({ trackEvent: checkout.trackEvent }));
vi.mock("@clerk/react", () => ({
  useAuth: () => ({ isLoaded: true, userId: checkout.userId }),
}));
vi.mock("@tanstack/react-query", async importOriginal => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => ({ invalidateQueries: checkout.invalidateQueries }),
}));
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  checkout.mutateAsync.mockReset();
  checkout.trackEvent.mockReset();
  checkout.refetch.mockReset();
  checkout.available = true;
  checkout.catalogError = false;
  checkout.userId = null;
  localStorage.clear();
  localStorage.setItem("farm-market-cart", JSON.stringify(savedCart));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const receipt = {
  id: 42, buyerName: "Buyer", buyerEmail: "buyer@example.test",
  totalAmount: 20, status: "pending", createdAt: new Date().toISOString(),
  items: [{ productId: 2, productName: "Honey", quantity: 2, priceAtOrder: 10 }],
};

async function submit() {
  render(<CartProvider><Cart /></CartProvider>);
  fireEvent.click(screen.getByRole("button", { name: /Continue to checkout/ }));
  fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Buyer" } });
  fireEvent.change(screen.getByLabelText("Email address"), { target: { value: "buyer@example.test" } });
  fireEvent.change(screen.getByLabelText("Order notes (optional)"), { target: { value: "Keep my notes" } });
  fireEvent.click(screen.getByRole("button", { name: /Place order/ }));
}
describe("Pickup checkout", () => {
  it("keeps the cart, email and notes after stock rejection without recording a paid order", async () => {
    checkout.mutateAsync.mockRejectedValue(new ApiError(
      new Response(null, { status: 409 }), { error: "Honey is unavailable." },
      { method: "POST", url: "/api/commerce/checkout" },
    ));
    await submit();
    expect((await screen.findByRole("alert")).textContent).toBe("Honey is unavailable.");
    expect(checkout.mutateAsync).toHaveBeenCalledWith({ data: {
      checkoutAttemptKey: expect.any(String),
      buyerName: "Buyer", buyerEmail: "buyer@example.test", notes: "Keep my notes", items: [{ productId: 2, quantity: 2 }],
    } });
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual(savedCart);
    expect((screen.getByLabelText("Email address") as HTMLInputElement).value).toBe("buyer@example.test");
    expect((screen.getByLabelText("Order notes (optional)") as HTMLInputElement).value).toBe("Keep my notes");
    expect(checkout.trackEvent).not.toHaveBeenCalledWith("order_placed", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "Your Cart" })).toBeTruthy();
  });
  it("uses a useful network error and retains the saved cart", async () => {
    checkout.mutateAsync.mockRejectedValue(new Error("Failed to fetch"));
    await submit();
    expect((await screen.findByRole("alert")).textContent).toContain("Your cart has been kept");
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual(savedCart);
  });
  it("blocks a saved item that the local catalog now marks unavailable", () => {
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
  it("uses the current catalog subtotal instead of the saved price", () => {
    render(<CartProvider><Cart /></CartProvider>);
    expect(screen.getByText("$20.00 USD", { selector: "p.text-3xl" })).toBeTruthy();
  });
  it("clears the cart only after a saved order and shows unpaid pickup terms", async () => {
    checkout.mutateAsync.mockResolvedValue(receipt);
    await submit();
    expect(await screen.findByRole("heading", { name: "Order received" })).toBeTruthy();
    expect(screen.getByText("Pay $20.00 USD at pickup")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual([]);
    expect(checkout.trackEvent).toHaveBeenCalledWith("order_placed", expect.objectContaining({
      order_id: 42, payment_method: "pay_at_pickup",
    }));
    expect(checkout.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/orders"] });
  });

  it("reuses the persisted attempt after a lost receipt, reload, and stock becoming unavailable", async () => {
    checkout.mutateAsync.mockRejectedValueOnce(new Error("Response lost"));
    await submit();
    await screen.findByText(/We couldn't confirm your order/);
    const original = checkout.mutateAsync.mock.calls[0][0];
    cleanup();
    checkout.available = false;
    checkout.mutateAsync.mockResolvedValueOnce(receipt);
    await submit();
    await screen.findByRole("heading", { name: "Order received" });
    expect(checkout.mutateAsync.mock.calls[1][0]).toEqual(original);
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual([]);
  });

  it("uses a new attempt for a later intentional purchase after a confirmed receipt", async () => {
    checkout.mutateAsync.mockResolvedValue(receipt);
    await submit();
    await screen.findByRole("heading", { name: "Order received" });
    const first = checkout.mutateAsync.mock.calls[0][0].data.checkoutAttemptKey;
    cleanup();
    localStorage.setItem("farm-market-cart", JSON.stringify(savedCart));
    await submit();
    await screen.findByRole("heading", { name: "Order received" });
    expect(checkout.mutateAsync.mock.calls[1][0].data.checkoutAttemptKey).not.toBe(first);
  });

  it("does not reuse a guest's attempt for an authenticated buyer", async () => {
    checkout.mutateAsync.mockRejectedValue(new Error("Response lost"));
    await submit();
    await screen.findByText(/We couldn't confirm your order/);
    const guestKey = checkout.mutateAsync.mock.calls[0][0].data.checkoutAttemptKey;
    cleanup();
    checkout.userId = "different-buyer";
    await submit();
    await screen.findByText(/We couldn't confirm your order/);
    expect(checkout.mutateAsync.mock.calls[1][0].data.checkoutAttemptKey).not.toBe(guestKey);
  });

  it("sends no order if the browser cannot persist the retry key", async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith("farm-market-checkout-attempts:")) throw new Error("Storage unavailable");
      original.call(this, key, value);
    });
    await submit();
    await screen.findByText(/No order was sent/);
    expect(checkout.mutateAsync).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("farm-market-cart")!)).toEqual(savedCart);
  });

  it("blocks rapid duplicate submits while the attempt key is being prepared", async () => {
    checkout.mutateAsync.mockRejectedValue(new Error("Response lost"));
    await submit();
    fireEvent.click(screen.getByRole("button", { name: /Place order/ }));
    await screen.findByText(/We couldn't confirm your order/);
    expect(checkout.mutateAsync).toHaveBeenCalledTimes(1);
  });

  it("keeps the original retry key when details are changed and later restored", async () => {
    checkout.mutateAsync.mockRejectedValue(new Error("Response lost"));
    await submit();
    await screen.findByText(/We couldn't confirm your order/);
    const firstKey = checkout.mutateAsync.mock.calls[0][0].data.checkoutAttemptKey;
    fireEvent.change(screen.getByLabelText("Order notes (optional)"), { target: { value: "A different order" } });
    fireEvent.click(screen.getByRole("button", { name: /Place order/ }));
    await screen.findByText(/We couldn't confirm your order/);
    expect(checkout.mutateAsync.mock.calls[1][0].data.checkoutAttemptKey).not.toBe(firstKey);
    fireEvent.change(screen.getByLabelText("Order notes (optional)"), { target: { value: "Keep my notes" } });
    fireEvent.click(screen.getByRole("button", { name: /Place order/ }));
    await screen.findByText(/We couldn't confirm your order/);
    expect(checkout.mutateAsync.mock.calls[2][0].data.checkoutAttemptKey).toBe(firstKey);
  });
});
