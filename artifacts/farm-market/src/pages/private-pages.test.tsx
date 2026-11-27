// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Orders from "./orders";
import OrderDetail from "./order-detail";
import FarmerRegister from "./farmer-register";

const mocks = vi.hoisted(() => ({
  auth: {
    isLoaded: false,
    isSignedIn: undefined as boolean | undefined,
    userId: undefined as string | undefined,
  },
  orderId: "42",
  navigate: vi.fn(),
  useListOrders: vi.fn(),
  useGetOrder: vi.fn(),
  createFarmer: vi.fn(),
  invalidateQueries: vi.fn(),
}));

// Exercise the real page bodies, unlike App.test.tsx. Only app-owned hook
// boundaries are stubbed; no Clerk network requests or OAuth behavior is modeled.
vi.mock("@clerk/react", () => ({
  useAuth: () => mocks.auth,
  useUser: () => ({
    user: mocks.auth.isSignedIn ? { firstName: "Buyer" } : null,
  }),
}));
vi.mock("@workspace/api-client-react", () => ({
  useListOrders: mocks.useListOrders,
  getListOrdersQueryKey: () => ["/api/orders"],
  useGetOrder: mocks.useGetOrder,
  getGetOrderQueryKey: (id: number) => [`/api/orders/${id}`],
  useCreateFarmer: () => ({ mutate: mocks.createFarmer, isPending: false }),
  getGetMyFarmerQueryKey: () => ["/api/farmers/me"],
  getListFarmersQueryKey: () => ["/api/farmers"],
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("wouter", async (importOriginal) => ({
  ...await importOriginal<typeof import("wouter")>(),
  useLocation: () => ["/", mocks.navigate],
  useParams: () => ({ id: mocks.orderId }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth = { isLoaded: false, isSignedIn: undefined, userId: undefined };
  mocks.orderId = "42";
  mocks.useListOrders.mockReturnValue({ data: undefined, isLoading: false });
  mocks.useGetOrder.mockReturnValue({ data: undefined, isLoading: false });
});
afterEach(cleanup);

describe.each([
  {
    name: "order history",
    Page: Orders,
    query: mocks.useListOrders,
    loginHeading: "Log in to view your orders",
    authenticatedTestId: "orders-authenticated",
  },
  {
    name: "order detail",
    Page: OrderDetail,
    query: mocks.useGetOrder,
    loginHeading: "Log in to view this order",
    authenticatedTestId: "order-detail-authenticated",
  },
])("$name authentication", ({ Page, query, loginHeading, authenticatedTestId }) => {
  it("keeps the private query disabled while Clerk is loading", () => {
    render(<Page />);
    expect(query).toHaveBeenCalled();
    expect(query.mock.lastCall?.at(-1).query.enabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
    expect(screen.queryByTestId(authenticatedTestId)).toBeNull();
    expect(screen.queryByText("Order not found")).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("keeps signed-out queries disabled and opens the current sign-in route", () => {
    mocks.auth = { isLoaded: true, isSignedIn: false, userId: undefined };
    render(<Page />);
    expect(query.mock.lastCall?.at(-1).query.enabled).toBe(false);
    expect(screen.getByRole("heading", { name: loginHeading })).toBeTruthy();
    expect(screen.queryByTestId(authenticatedTestId)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("/sign-in");
  });

  it("enables the correct request when Clerk finishes loading a signed-in user", () => {
    mocks.useListOrders.mockReturnValue({ data: [], isLoading: false });
    mocks.useGetOrder.mockReturnValue({
      data: {
        id: 42, status: "pending", buyerName: "Buyer",
        buyerEmail: "buyer@example.test", totalAmount: 12, items: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      isLoading: false,
    });
    const view = render(<Page />);
    expect(query.mock.lastCall?.at(-1).query.enabled).toBe(false);

    mocks.auth = { isLoaded: true, isSignedIn: true, userId: "buyer-a" };
    view.rerender(<Page />);
    if (Page === Orders) {
      expect(mocks.useListOrders).toHaveBeenLastCalledWith({
        query: { enabled: true, queryKey: ["/api/orders", "buyer-a"] },
      });
    } else {
      expect(mocks.useGetOrder).toHaveBeenLastCalledWith(42, {
        query: { enabled: true, queryKey: ["/api/orders/42"] },
      });
    }
    expect(screen.getByTestId(authenticatedTestId)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
  });
});

describe("farmer registration authentication", () => {
  it("shows loading without exposing the form or submitting a request", () => {
    render(<FarmerRegister />);
    expect(screen.getByRole("status").textContent).toContain("Loading");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Register my farm" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
    expect(mocks.createFarmer).not.toHaveBeenCalled();
  });

  it("requires signed-out visitors to use the current sign-in route", () => {
    mocks.auth = { isLoaded: true, isSignedIn: false, userId: undefined };
    render(<FarmerRegister />);
    expect(screen.getByRole("heading", { name: "Log in to register your farm" })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("/sign-in");
    expect(mocks.createFarmer).not.toHaveBeenCalled();
  });

  it("allows a registration request only after sign-in has loaded and the form is submitted", () => {
    const view = render(<FarmerRegister />);
    mocks.auth = { isLoaded: true, isSignedIn: true, userId: "farmer-a" };
    view.rerender(<FarmerRegister />);

    const submit = screen.getByRole("button", { name: "Register my farm" });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    expect(mocks.createFarmer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: /Farm or Business Name/ }), {
      target: { value: "Sunrise Farm" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Location/ }), {
      target: { value: "Town" },
    });
    fireEvent.click(submit);
    expect(mocks.createFarmer).toHaveBeenCalledExactlyOnceWith(
      { data: { name: "Sunrise Farm", location: "Town", bio: undefined } },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
  });
});
