// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import type { ClerkProvider, SignIn, SignUp } from "@clerk/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const clerk = vi.hoisted(() => ({
  provider: null as ComponentProps<typeof ClerkProvider> | null,
  signIn: null as ComponentProps<typeof SignIn> | null,
  signUp: null as ComponentProps<typeof SignUp> | null,
  signedIn: false,
  signOut: vi.fn().mockResolvedValue(undefined),
  addListener: vi.fn(() => () => {}),
  publishableKeyFromHost: vi.fn((_host: string, key: string) => key),
}));

// Only the app/SDK boundary is simulated. No OAuth endpoints, provider buttons,
// account settings, or Clerk-owned redirect decisions are implemented here.
vi.mock("@clerk/react", () => ({
  ClerkProvider: (props: ComponentProps<typeof ClerkProvider>) => {
    clerk.provider = props;
    return props.children;
  },
  SignIn: (props: ComponentProps<typeof SignIn>) => {
    clerk.signIn = props;
    return <section aria-label="Sign-in screen"><a href={props.signUpUrl}>Create account</a></section>;
  },
  SignUp: (props: ComponentProps<typeof SignUp>) => {
    clerk.signUp = props;
    return <section aria-label="Sign-up screen"><a href={props.signInUrl}>Existing account</a></section>;
  },
  Show: ({ when, children }: { when: string; children: ReactNode }) =>
    (when === "signed-in") === clerk.signedIn ? children : null,
  useUser: () => ({
    isSignedIn: clerk.signedIn,
    user: clerk.signedIn ? { firstName: "Buyer" } : null,
  }),
  useClerk: () => ({ signOut: clerk.signOut, addListener: clerk.addListener }),
}));
vi.mock("@clerk/react/internal", () => ({
  publishableKeyFromHost: clerk.publishableKeyFromHost,
}));
vi.mock("@clerk/themes", () => ({ shadcn: {} }));

// Keep the real App, Wouter, Layout and CartProvider; unrelated page data is not
// part of this route contract and must not require a running API or live account.
vi.mock("./pages/home", () => ({ default: () => <h1>Market home</h1> }));
vi.mock("./pages/orders", () => ({ default: () => <h1>My orders</h1> }));
vi.mock("./pages/order-detail", () => ({ default: () => <h1>Order detail</h1> }));
vi.mock("./pages/products", () => ({ default: () => <h1>Products</h1> }));
vi.mock("./pages/product-detail", () => ({ default: () => null }));
vi.mock("./pages/farmers", () => ({ default: () => null }));
vi.mock("./pages/farmer-detail", () => ({ default: () => null }));
vi.mock("./pages/farmer-register", () => ({ default: () => null }));
vi.mock("./pages/farmer-portal", () => ({ default: () => null }));
vi.mock("./pages/cart", () => ({ default: () => null }));

describe.each(["", "/market"])("authentication routes with base %j", (base) => {
  let App: typeof import("./App").default;
  const url = (path: string) => `${base}${path}`;
  const configuredKey = base ? "pk_test_changed_route_fixture" : "pk_test_route_fixture";

  beforeAll(async () => {
    // App and Layout read Vite configuration at module load. Reload both for
    // each configuration, rather than testing a copied route implementation.
    vi.resetModules();
    vi.stubEnv("BASE_URL", `${base}/`);
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", configuredKey);
    vi.stubEnv("VITE_CLERK_PROXY_URL", `${base}/api/clerk`);
    App = (await import("./App")).default;
    expect(clerk.publishableKeyFromHost).toHaveBeenCalledWith(
      window.location.hostname, configuredKey,
    );
  });

  beforeEach(() => {
    clerk.signedIn = false;
    clerk.provider = null;
    clerk.signIn = null;
    clerk.signUp = null;
    localStorage.clear();
    window.history.replaceState(null, "", url("/"));
  });

  function open(path: string) {
    window.history.replaceState(null, "", url(path));
    return render(<App />);
  }

  it("redirects the legacy login alias to the current sign-in screen", async () => {
    open("/login");
    await screen.findByRole("region", { name: "Sign-in screen" });
    expect(window.location.pathname).toBe(url("/sign-in"));
    expect(clerk.signUp).toBeNull();
  });

  it.each(["/sign-in", "/sign-in/sso-callback", "/sign-in/factor-one"])(
    "keeps %s on the sign-in screen with app-owned path routing",
    (path) => {
      open(path);
      expect(screen.getByRole("region", { name: "Sign-in screen" })).toBeTruthy();
      expect(window.location.pathname).toBe(url(path));
      expect(clerk.signIn).toMatchObject({
        routing: "path", path: url("/sign-in"), signUpUrl: url("/sign-up"),
      });
      expect(screen.getByRole("link", { name: "Create account" }).getAttribute("href")).toBe(url("/sign-up"));
    },
  );

  it.each(["/sign-up", "/sign-up/sso-callback", "/sign-up/verify-email-address"])(
    "keeps %s on the sign-up screen with a link back to sign-in",
    (path) => {
      open(path);
      expect(screen.getByRole("region", { name: "Sign-up screen" })).toBeTruthy();
      expect(window.location.pathname).toBe(url(path));
      expect(clerk.signUp).toMatchObject({
        routing: "path", path: url("/sign-up"), signInUrl: url("/sign-in"),
      });
      expect(screen.getByRole("link", { name: "Existing account" }).getAttribute("href")).toBe(url("/sign-in"));
    },
  );

  it("passes the edited key, proxy and route configuration to Clerk", () => {
    open("/sign-in");
    expect(clerk.provider).toMatchObject({
      publishableKey: configuredKey,
      proxyUrl: `${base}/api/clerk`,
      signInUrl: url("/sign-in"),
      signUpUrl: url("/sign-up"),
    });
  });

  it("pushes a return destination through the real router without losing query or hash", async () => {
    open("/sign-in");
    act(() => { clerk.provider!.routerPush!(url("/orders/42?source=signin#receipt")); });
    await screen.findByRole("heading", { name: "Order detail" });
    expect(window.location.pathname).toBe(url("/orders/42"));
    expect(window.location.search).toBe("?source=signin");
    expect(window.location.hash).toBe("#receipt");
    // A push must retain the previous screen in browser history.
    act(() => window.history.back());
    await screen.findByRole("region", { name: "Sign-in screen" });
  });

  it("replaces the current screen when Clerk requests replacement navigation", async () => {
    open("/products");
    fireEvent.click(screen.getByRole("link", { name: "Log in" }));
    await screen.findByRole("region", { name: "Sign-in screen" });
    act(() => { clerk.provider!.routerReplace!(url("/sign-up?source=signin")); });
    await screen.findByRole("region", { name: "Sign-up screen" });
    expect(window.location.pathname).toBe(url("/sign-up"));
    expect(window.location.search).toBe("?source=signin");
    act(() => window.history.back());
    await screen.findByRole("heading", { name: "Products" });
    expect(window.location.pathname).toBe(url("/products"));
  });

  it("keeps the home page public for signed-out visitors", () => {
    open("/");
    expect(screen.getByRole("heading", { name: "Market home" })).toBeTruthy();
    expect(window.location.pathname).toBe(url("/"));
  });

  it("keeps signed-in visitors on the home page", () => {
    clerk.signedIn = true;
    open("/");
    expect(screen.getByRole("heading", { name: "Market home" })).toBeTruthy();
    expect(window.location.pathname).toBe(url("/"));
  });

  it("opens home from navigation when signed in", async () => {
    clerk.signedIn = true;
    open("/orders");
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    await screen.findByRole("heading", { name: "Market home" });
    expect(window.location.pathname).toBe(url("/"));
  });

  it("opens sign-in from desktop navigation", async () => {
    open("/");
    const login = screen.getByRole("link", { name: "Log in" });
    expect(login.getAttribute("href")).toBe(url("/sign-in"));
    fireEvent.click(login);
    await screen.findByRole("region", { name: "Sign-in screen" });
    expect(window.location.pathname).toBe(url("/sign-in"));
  });

  it("opens sign-in from mobile navigation and closes the menu", async () => {
    open("/");
    fireEvent.click(screen.getByRole("button", { name: "" }));
    const mobileLogin = screen.getAllByRole("link", { name: "Log in" })[1];
    expect(mobileLogin.getAttribute("href")).toBe(url("/sign-in"));
    fireEvent.click(mobileLogin);
    await screen.findByRole("region", { name: "Sign-in screen" });
    expect(screen.getAllByRole("link", { name: "Log in" })).toHaveLength(1);
    expect(window.location.pathname).toBe(url("/sign-in"));
  });

  it.each(["desktop", "mobile"])(
    "requests a base-aware return home on %s sign-out and closes its menu",
    async (menu) => {
      clerk.signedIn = true;
      open("/orders");
      fireEvent.click(screen.getByRole("button", { name: menu === "desktop" ? "Buyer" : "" }));
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      expect(clerk.signOut).toHaveBeenCalledWith({ redirectUrl: base || "/" });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull());
    },
  );
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

afterAll(() => vi.unstubAllEnvs());
