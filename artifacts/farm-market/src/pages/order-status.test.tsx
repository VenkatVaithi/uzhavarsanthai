// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FulfillmentStatus } from "@workspace/api-client-react";
import Orders from "./orders";
import OrderDetail from "./order-detail";

const fixture = vi.hoisted(() => ({
  order: {
    id: 42, buyerName: "Buyer", buyerEmail: "buyer@example.test",
    status: "pending", totalAmount: 12, notes: null, items: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  },
}));

vi.mock("@clerk/react", () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: true }),
  useUser: () => ({ user: { firstName: "Buyer", primaryEmailAddress: { emailAddress: "buyer@example.test" } } }),
}));
vi.mock("@workspace/api-client-react", async importOriginal => ({
  ...await importOriginal<typeof import("@workspace/api-client-react")>(),
  useListOrders: () => ({ data: [fixture.order], isLoading: false }),
  useGetOrder: () => ({ data: fixture.order, isLoading: false }),
}));
vi.mock("wouter", async importOriginal => ({
  ...await importOriginal<typeof import("wouter")>(),
  useParams: () => ({ id: "42" }),
  useLocation: () => ["/orders", vi.fn()],
}));

afterEach(cleanup);

describe("supported fulfillment status displays", () => {
  const labels = {
    pending: ["Pending", "Pending"],
    confirmed: ["Confirmed", "Confirmed"],
    shipped: ["Shipped", "On its way"],
    delivered: ["Delivered", "Delivered"],
    cancelled: ["Cancelled", "Cancelled"],
  } satisfies Record<FulfillmentStatus, [string, string]>;

  it.each(Object.values(FulfillmentStatus))("renders %s in order history and detail", status => {
    fixture.order.status = status;
    const list = render(<Orders />);
    expect(screen.getByText(labels[status][0])).toBeTruthy();
    list.unmount();
    render(<OrderDetail />);
    expect(screen.getAllByText(labels[status][1]).length).toBeGreaterThan(0);
    if (status === "cancelled") {
      expect(screen.getByText("This order has been cancelled.")).toBeTruthy();
      expect(screen.queryByText("Pending")).toBeNull();
    } else {
      expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
    }
  });

  it("does not misrepresent unsupported legacy statuses as pending", () => {
    fixture.order.status = "fulfilled";
    const list = render(<Orders />);
    expect(screen.getByText("Unknown status")).toBeTruthy();
    expect(screen.queryByText("Pending")).toBeNull();
    list.unmount();
    render(<OrderDetail />);
    expect(screen.getByText("Unknown status")).toBeTruthy();
    expect(screen.getByText(/unrecognized fulfillment status/)).toBeTruthy();
    expect(screen.queryByText("Pending")).toBeNull();
  });
});
