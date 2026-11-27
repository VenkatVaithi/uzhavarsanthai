import { clerkClient, getAuth } from "@clerk/express";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

declare global {
  namespace Express {
    interface Request {
      dbUser?: typeof usersTable.$inferSelect;
    }
  }
}

function claimAsString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

type DbUser = typeof usersTable.$inferSelect;

export interface BridgeAuth {
  userId?: string | null;
  sessionClaims?: Record<string, unknown> | null;
}

export interface UserBridgeStore {
  findById(id: string): Promise<DbUser | undefined>;
  insert(values: {
    id: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
  }): Promise<DbUser | undefined>;
}

const userBridgeStore: UserBridgeStore = {
  async findById(id) {
    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, id))
      .limit(1);
    return user;
  },
  async insert(values) {
    const [user] = await db
      .insert(usersTable)
      .values(values)
      .onConflictDoNothing()
      .returning();
    return user;
  },
};

export async function resolveLocalUser(
  auth: BridgeAuth,
  store: UserBridgeStore,
): Promise<DbUser | undefined> {
  const clerkId = claimAsString(auth.userId);
  if (!clerkId) {
    return undefined;
  }

  // Only Clerk's authenticated subject identifies a native account. Custom
  // session claims and email matches are never ownership evidence.
  const nativeUser = await store.findById(clerkId);
  const profile = await clerkClient.users.getUser(clerkId);
  if (profile.id !== clerkId) return undefined;
  const primaryEmail = profile.emailAddresses.find(
    (address) => address.id === profile.primaryEmailAddressId,
  );
  const email = primaryEmail?.verification?.status === "verified"
    ? claimAsString(primaryEmail.emailAddress)?.toLowerCase() ?? null
    : null;

  // externalId is assigned by the trusted Clerk migration/admin API, not by
  // session templates or user-editable metadata. Clerk enforces its uniqueness.
  // Fail closed on missing evidence or conflicting native/legacy identities.
  const legacyId = claimAsString(profile.externalId);
  if (legacyId && legacyId !== clerkId) {
    const legacyUser = await store.findById(legacyId);
    if (nativeUser || !legacyUser || !email ||
        legacyUser.email?.trim().toLowerCase() !== email) {
      return undefined;
    }
    return legacyUser;
  }

  if (nativeUser) return nativeUser;
  if (!email) return undefined;

  const inserted = await store.insert({
    id: clerkId,
    email,
    firstName: profile.firstName,
    lastName: profile.lastName,
  });
  // An email conflict must never fall back to the row owning that email.
  return inserted ?? await store.findById(clerkId);
}

export function createRequireAuth(
  readAuth: (req: Request) => BridgeAuth = (req) => getAuth(req),
  store: UserBridgeStore = userBridgeStore,
) {
  return async function requireClerkAuth(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const auth = readAuth(req);
    const hasIdentity = claimAsString(auth.userId);

    if (!hasIdentity) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const dbUser = await resolveLocalUser(auth, store);

    if (!dbUser) {
      res.status(403).json({ error: "Account access unavailable" });
      return;
    }

    req.dbUser = dbUser;
    next();
  };
}

export const requireAuth = createRequireAuth();