import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRequireAuth, resolveLocalUser, type UserBridgeStore } from "./requireAuth";

const fixtures = vi.hoisted(() => ({ getUser: vi.fn() }));
vi.mock("@clerk/express", () => ({
  getAuth: vi.fn(),
  clerkClient: { users: { getUser: fixtures.getUser } },
}));

const localUser = {
  id: "user_native", email: "buyer@example.com", firstName: "Buyer", lastName: "One",
  profileImageUrl: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
};
const legacyUser = { ...localUser, id: "legacy-id" };
const profile = {
  id: "user_native", externalId: null, firstName: "Buyer", lastName: "One",
  primaryEmailAddressId: "email_primary",
  emailAddresses: [{
    id: "email_primary", emailAddress: " Buyer@Example.COM ", verification: { status: "verified" },
  }],
};
function store(overrides: Partial<UserBridgeStore> = {}): UserBridgeStore {
  return {
    findById: vi.fn().mockResolvedValue(undefined),
    insert: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
beforeEach(() => {
  fixtures.getUser.mockReset().mockResolvedValue(profile);
});

describe("Clerk local-user bridge", () => {
  it("uses only the native subject, never a custom user-ID claim", async () => {
    const bridge = store({ findById: vi.fn().mockResolvedValue(localUser) });
    expect(await resolveLocalUser({
      userId: "user_native", sessionClaims: { userId: "victim", email: "victim@example.test" },
    }, bridge)).toEqual(localUser);
    expect(bridge.findById).toHaveBeenCalledExactlyOnceWith("user_native");
    expect(fixtures.getUser).toHaveBeenCalledWith("user_native");
  });

  it("accepts a migrated account only through server-managed externalId and verified matching email", async () => {
    fixtures.getUser.mockResolvedValue({ ...profile, externalId: legacyUser.id });
    const bridge = store({
      findById: vi.fn(async id => id === legacyUser.id ? legacyUser : undefined),
    });
    expect(await resolveLocalUser({ userId: "user_native" }, bridge)).toEqual(legacyUser);
    expect(bridge.insert).not.toHaveBeenCalled();
  });

  it.each(["unverified", "failed", undefined])("rejects a migration with %s email verification", async status => {
    fixtures.getUser.mockResolvedValue({
      ...profile, externalId: legacyUser.id,
      emailAddresses: [{ id: "email_primary", emailAddress: localUser.email, verification: { status } }],
    });
    const bridge = store({ findById: vi.fn(async id => id === legacyUser.id ? legacyUser : undefined) });
    expect(await resolveLocalUser({
      userId: "user_native", sessionClaims: { email_verified: true, userId: legacyUser.id },
    }, bridge)).toBeUndefined();
    expect(bridge.insert).not.toHaveBeenCalled();
  });

  it.each(["other@example.com", null])("rejects a migrated account whose stored email is %s", async email => {
    fixtures.getUser.mockResolvedValue({ ...profile, externalId: legacyUser.id });
    const bridge = store({ findById: vi.fn(async id => id === legacyUser.id ? { ...legacyUser, email } : undefined) });
    expect(await resolveLocalUser({ userId: "user_native" }, bridge)).toBeUndefined();
  });

  it("rejects conflicting native and migrated accounts", async () => {
    fixtures.getUser.mockResolvedValue({ ...profile, externalId: legacyUser.id });
    const bridge = store({
      findById: vi.fn(async id => id === legacyUser.id ? legacyUser : localUser),
    });
    expect(await resolveLocalUser({ userId: "user_native" }, bridge)).toBeUndefined();
    expect(bridge.insert).not.toHaveBeenCalled();
  });

  it("does not provision when a migration target is missing", async () => {
    fixtures.getUser.mockResolvedValue({ ...profile, externalId: "missing" });
    const bridge = store();
    expect(await resolveLocalUser({ userId: "user_native" }, bridge)).toBeUndefined();
    expect(bridge.insert).not.toHaveBeenCalled();
  });

  it("provisions using the native ID and authoritative verified primary email", async () => {
    const bridge = store({ insert: vi.fn().mockResolvedValue(localUser) });
    expect(await resolveLocalUser({
      userId: "user_native", sessionClaims: { userId: "victim", email: "victim@example.test" },
    }, bridge)).toEqual(localUser);
    expect(bridge.insert).toHaveBeenCalledWith({
      id: "user_native", email: localUser.email, firstName: "Buyer", lastName: "One",
    });
  });

  it.each(["verified", "unverified"])("never links another account by %s email", async status => {
    fixtures.getUser.mockResolvedValue({
      ...profile,
      emailAddresses: [{ ...profile.emailAddresses[0], verification: { status } }],
    });
    // Simulates the unique email constraint rejecting a new ID using an existing email.
    const bridge = store();
    expect(await resolveLocalUser({
      userId: "user_native", sessionClaims: { email: legacyUser.email, userId: legacyUser.id },
    }, bridge)).toBeUndefined();
    expect(bridge.findById).not.toHaveBeenCalledWith(legacyUser.id);
    expect(bridge.insert).toHaveBeenCalledTimes(status === "verified" ? 1 : 0);
  });

  it("does not substitute a verified secondary email for an unverified primary email", async () => {
    fixtures.getUser.mockResolvedValue({
      ...profile, primaryEmailAddressId: "unverified",
      emailAddresses: [...profile.emailAddresses, {
        id: "unverified", emailAddress: "victim@example.test", verification: { status: "unverified" },
      }],
    });
    const bridge = store();
    expect(await resolveLocalUser({ userId: "user_native" }, bridge)).toBeUndefined();
    expect(bridge.insert).not.toHaveBeenCalled();
  });

  it("handles a concurrent native-account insert without resolving by email", async () => {
    const bridge = store({
      findById: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(localUser),
    });
    expect(await resolveLocalUser({ userId: "user_native" }, bridge)).toEqual(localUser);
    expect(bridge.findById).toHaveBeenNthCalledWith(2, "user_native");
  });

  it("fails closed when Clerk cannot supply authoritative account evidence", async () => {
    fixtures.getUser.mockRejectedValue(new Error("Clerk unavailable"));
    const bridge = store();
    await expect(resolveLocalUser({ userId: "user_native" }, bridge)).rejects.toThrow("Clerk unavailable");
    expect(bridge.insert).not.toHaveBeenCalled();
  });

  it.each([{}, { sessionClaims: { userId: legacyUser.id } }])("returns 401 without an authenticated subject: %j", async auth => {
    const bridge = store();
    const status = vi.fn().mockReturnThis(), json = vi.fn(), next = vi.fn();
    await createRequireAuth(() => auth, bridge)({} as never, { status, json } as never, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(bridge.findById).not.toHaveBeenCalled();
  });

  it("does not reach protected reads or writes when an email collision prevents provisioning", async () => {
    const bridge = store();
    const status = vi.fn().mockReturnThis(), json = vi.fn(), next = vi.fn();
    const req = {} as Parameters<ReturnType<typeof createRequireAuth>>[0];
    await createRequireAuth(() => ({ userId: "user_native" }), bridge)(req, { status, json } as never, next);
    expect(status).toHaveBeenCalledWith(403);
    expect(req.dbUser).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects expired sessions and resumes only with the authenticated subject", async () => {
    const bridge = store({ findById: vi.fn().mockResolvedValue(localUser) });
    let auth: { userId: string | null } = { userId: "user_native" };
    const middleware = createRequireAuth(() => auth, bridge);
    const next = vi.fn(), status = vi.fn().mockReturnThis();
    await middleware({} as never, {} as never, next);
    auth = { userId: null };
    await middleware({} as never, { status, json: vi.fn() } as never, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).toHaveBeenCalledOnce();
    auth = { userId: "user_native" };
    await middleware({} as never, {} as never, next);
    expect(next).toHaveBeenCalledTimes(2);
  });
});
