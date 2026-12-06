// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({
  isLoaded: true, isSignedIn: true, user: { id: "operator-a" } as { id: string } | null,
}));
vi.mock("@clerk/react", () => ({ useUser: () => identity }));

import OrderRecoveryPage from "./order-recovery";

const record = {
  id: 7, orderId: 42, buyerUserId: "verified-local",
  operatorUserId: "operator-a", operatorClerkId: "clerk-a",
  verificationMethod: "receipt_verified", evidenceReference: "support/case-123",
  createdAt: "2026-11-13T00:00:00Z",
};
let client: QueryClient;
let accessStatus: number;
let lookupStatus: number;
let postStatus: number;
let audit: { orderId: number; buyerUserId: string | null; recovery: typeof record | null };
let requests: Array<{ url: string; method: string; body: unknown }>;
let holdPost: Promise<void> | null;

beforeEach(() => {
  identity.isLoaded = true;
  identity.isSignedIn = true;
  identity.user = { id: "operator-a" };
  accessStatus = lookupStatus = postStatus = 200;
  audit = { orderId: 42, buyerUserId: null, recovery: null };
  requests = [];
  holdPost = null;
  // jsdom has no layout observer; keep the real Radix checkbox behavior.
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.endsWith("/support/order-recovery/access")) {
      return Response.json(accessStatus === 200 ? { allowed: true } : { error: "denied" }, { status: accessStatus });
    }
    if (method === "POST") {
      if (holdPost) await holdPost;
      if (postStatus === 0) throw new TypeError("Network failed");
      if (postStatus === 200) audit = { orderId: 42, buyerUserId: record.buyerUserId, recovery: record };
      return Response.json(postStatus === 200 ? record : { error: "recovery refused" }, { status: postStatus });
    }
    return Response.json(lookupStatus === 200 ? audit : { error: "order not found" }, { status: lookupStatus });
  }));
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

function mount() {
  return render(<QueryClientProvider client={client}><OrderRecoveryPage /></QueryClientProvider>);
}
function posts() { return requests.filter(r => r.method === "POST"); }
async function lookup() {
  await screen.findByTestId("input-order-id");
  fireEvent.change(screen.getByTestId("input-order-id"), { target: { value: "42" } });
  fireEvent.click(screen.getByTestId("button-lookup"));
}
async function fillForm() {
  await screen.findByTestId("form-recovery");
  fireEvent.change(screen.getByTestId("input-buyer-id"), { target: { value: record.buyerUserId } });
  fireEvent.click(screen.getByTestId("radio-method-receipt_verified"));
  fireEvent.change(screen.getByTestId("input-case-reference"), { target: { value: record.evidenceReference } });
  fireEvent.click(screen.getByTestId("checkbox-proof-ack"));
  fireEvent.click(screen.getByTestId("checkbox-destination-ack"));
}
async function review() {
  fireEvent.click(screen.getByTestId("button-review-recovery"));
  await screen.findByTestId("dialog-confirm-recovery");
}

describe("administrator support recovery screen", () => {
  it("does not fetch or expose support controls when signed out", () => {
    identity.isSignedIn = false;
    identity.user = null;
    mount();
    expect(screen.getByTestId("state-signed-out")).toBeTruthy();
    expect(screen.queryByTestId("form-lookup")).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it("hides the workspace when the server denies administrator access", async () => {
    accessStatus = 403;
    mount();
    await screen.findByTestId("state-denied");
    expect(screen.queryByTestId("form-lookup")).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("offers retry when administrator access cannot be checked", async () => {
    accessStatus = 500;
    mount();
    await screen.findByTestId("state-access-error");
    expect(screen.queryByTestId("form-lookup")).toBeNull();
    accessStatus = 200;
    fireEvent.click(screen.getByTestId("button-retry-access"));
    await screen.findByTestId("form-lookup");
  });

  it("distinguishes missing orders from an unclaimed order", async () => {
    lookupStatus = 404;
    mount();
    await lookup();
    await screen.findByTestId("state-order-missing");
    expect(screen.queryByTestId("form-recovery")).toBeNull();
  });

  it.each([
    { buyerUserId: "existing-owner", recovery: null },
    { buyerUserId: null, recovery: record },
  ])("blocks an existing owner or prior recovery: %j", async state => {
    audit = { orderId: 42, ...state };
    mount();
    await lookup();
    await screen.findByTestId("text-recovery-blocked");
    expect(screen.queryByTestId("form-recovery")).toBeNull();
    if (state.recovery) expect(screen.getByTestId("text-recovery-reference").textContent).toBe(record.evidenceReference);
  });

  it("requires both independent verification acknowledgments and a valid case reference", async () => {
    mount();
    await lookup();
    await screen.findByTestId("form-recovery");
    fireEvent.click(screen.getByTestId("button-review-recovery"));
    expect(screen.getByTestId("error-proof-ack")).toBeTruthy();
    expect(screen.getByTestId("error-destination-ack")).toBeTruthy();
    expect(screen.getByTestId("error-case-reference")).toBeTruthy();
    expect(screen.queryByTestId("dialog-confirm-recovery")).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("requires confirmation, supports cancel, and sends the exact snapshot only once", async () => {
    let release!: () => void;
    holdPost = new Promise<void>(resolve => { release = resolve; });
    const invalidation = vi.spyOn(client, "invalidateQueries");
    mount();
    await lookup();
    await fillForm();
    await review();
    expect(screen.getByTestId("confirm-order-id").textContent).toBe("#42");
    expect(screen.getByTestId("confirm-buyer-id").textContent).toBe(record.buyerUserId);
    expect(screen.getByTestId("confirm-case-reference").textContent).toBe(record.evidenceReference);
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId("button-cancel-recovery"));
    expect(screen.queryByTestId("dialog-confirm-recovery")).toBeNull();
    expect(posts()).toHaveLength(0);
    await review();
    fireEvent.click(screen.getByTestId("button-confirm-recovery"));
    fireEvent.click(screen.getByTestId("button-confirm-recovery"));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({
      url: "/api/orders/42/ownership", method: "POST",
      body: { buyerUserId: record.buyerUserId, verificationMethod: "receipt_verified", evidenceReference: record.evidenceReference },
    });
    release();
    await screen.findByTestId("state-recovery-success");
    expect(screen.queryByTestId("dialog-confirm-recovery")).toBeNull();
    expect(screen.queryByTestId("form-recovery")).toBeNull();
    expect(invalidation.mock.calls.map(args => args[0]?.queryKey)).toEqual(expect.arrayContaining([
      ["/api/orders"], ["/api/orders/42"], ["/api/orders/42/ownership"],
    ]));
  });

  it.each([404, 409, 0])("explains submission outcome %s without retrying", async status => {
    postStatus = status;
    mount();
    await lookup();
    await fillForm();
    await review();
    fireEvent.click(screen.getByTestId("button-confirm-recovery"));
    await screen.findByTestId(`state-recovery-error-${status || "uncertain"}`);
    expect(posts()).toHaveLength(1);
    expect(screen.queryByTestId("dialog-confirm-recovery")).toBeNull();
    expect(screen.queryByTestId("state-recovery-success")).toBeNull();
    if (status === 409 || status === 0) {
      expect((screen.getByTestId("button-review-recovery") as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it.each(["lookup", "assignment"])("removes sensitive workspace on a %s 403", async stage => {
    mount();
    if (stage === "lookup") lookupStatus = 403;
    await lookup();
    if (stage === "assignment") {
      await fillForm();
      await review();
      postStatus = 403;
      fireEvent.click(screen.getByTestId("button-confirm-recovery"));
    }
    await screen.findByTestId("state-denied");
    expect(screen.queryByTestId("form-lookup")).toBeNull();
    expect(screen.queryByTestId("input-buyer-id")).toBeNull();
    expect(screen.queryByTestId("dialog-confirm-recovery")).toBeNull();
  });

  it("clears the result when changing order IDs and sensitive state when changing accounts", async () => {
    const view = mount();
    await lookup();
    await fillForm();
    fireEvent.change(screen.getByTestId("input-order-id"), { target: { value: "43" } });
    expect(screen.queryByTestId("form-recovery")).toBeNull();
    expect(screen.getByTestId("state-no-lookup")).toBeTruthy();
    identity.user = { id: "shopper-b" };
    accessStatus = 403;
    view.rerender(<QueryClientProvider client={client}><OrderRecoveryPage /></QueryClientProvider>);
    await screen.findByTestId("state-denied");
    expect(screen.queryByDisplayValue(record.buyerUserId)).toBeNull();
  });
});
