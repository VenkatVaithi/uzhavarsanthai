// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FarmerPortal from "./farmer-portal";

const mocks = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true, userId: "owner-a" },
  query: { data: null as null | { id: number; name: string; location: string }, isPending: false, isError: false, refetch: vi.fn() },
  useGetMyFarmer: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("@clerk/react", () => ({
  useAuth: () => mocks.auth,
  // Missing names used to match the first farm via includes("").
  useUser: () => ({ user: { firstName: null, lastName: null } }),
}));
vi.mock("@workspace/api-client-react", () => ({
  getGetMyFarmerQueryKey: () => ["/api/farmers/me"],
  useGetMyFarmer: mocks.useGetMyFarmer,
}));
vi.mock("wouter", () => ({ useLocation: () => ["/farmer-portal", mocks.navigate] }));

beforeEach(() => {
  mocks.auth = { isLoaded: true, isSignedIn: true, userId: "owner-a" };
  mocks.query = { data: null, isPending: false, isError: false, refetch: vi.fn() };
  mocks.useGetMyFarmer.mockImplementation(() => mocks.query);
});
afterEach(cleanup);

describe("Farmer Portal", () => {
  it("uses only the server-owned farm even when account names are blank", () => {
    mocks.query.data = { id: 7, name: "Unrelated Farm", location: "Town" };
    render(<FarmerPortal />);
    expect(screen.getByText("Unrelated Farm")).toBeTruthy();
    fireEvent.click(screen.getByText("View profile"));
    expect(mocks.navigate).toHaveBeenCalledWith("/farmers/7");
    expect(mocks.useGetMyFarmer).toHaveBeenCalledWith({
      query: { queryKey: ["/api/farmers/me", "owner-a"], enabled: true, staleTime: 0, retry: false },
    });
  });

  it("does not offer registration as an empty-state while the farm is loading", () => {
    mocks.query.isPending = true;
    render(<FarmerPortal />);
    expect(screen.getByRole("status").textContent).toContain("Loading your farm");
    expect(screen.queryByText("Register your farm")).toBeNull();
  });

  it("shows a retryable error rather than treating a failed request as no farm", () => {
    mocks.query.isError = true;
    render(<FarmerPortal />);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Register your farm")).toBeNull();
    fireEvent.click(screen.getByText("Try again"));
    expect(mocks.query.refetch).toHaveBeenCalledOnce();
  });

  it("explains the unlinked legacy-farm case without guessing an owner", () => {
    render(<FarmerPortal />);
    expect(screen.getByText(/No farm is linked/).textContent).toContain("contact the market team");
    expect(screen.getByText("Register your farm")).toBeTruthy();
  });

  it("disables the lookup for signed-out visitors", () => {
    mocks.auth.isSignedIn = false;
    render(<FarmerPortal />);
    expect(screen.getByText("Log in to access the Farmer Portal")).toBeTruthy();
    expect(mocks.useGetMyFarmer.mock.lastCall?.[0].query.enabled).toBe(false);
  });

  it("uses a separate cache key after switching accounts", () => {
    const view = render(<FarmerPortal />);
    mocks.auth.userId = "owner-b";
    mocks.query.data = null;
    view.rerender(<FarmerPortal />);
    expect(mocks.useGetMyFarmer.mock.lastCall?.[0].query.queryKey).toEqual(["/api/farmers/me", "owner-b"]);
  });
});
