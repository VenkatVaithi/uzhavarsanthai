import { clerkClient, getAuth } from "@clerk/express";
import type { NextFunction, Request, Response } from "express";
import { db, farmersTable, productsTable } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";

declare global {
  namespace Express {
    interface Request {
      farmAdmin?: boolean;
    }
  }
}

// Run after requireAuth. Like order-management grants, admin access is read
// directly from server-managed metadata, never session/body/unsafe metadata.
export async function requireFarmWriter(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const { publicMetadata } = await clerkClient.users.getUser(getAuth(req).userId!);
  req.farmAdmin = publicMetadata.role === "admin";
  next();
}

export function farmWriteScope(req: Request) {
  return req.farmAdmin ? undefined : eq(farmersTable.userId, req.dbUser!.id);
}

export function productWriteScope(req: Request) {
  return req.farmAdmin ? undefined : inArray(
    productsTable.farmerId,
    db.select({ id: farmersTable.id }).from(farmersTable).where(farmWriteScope(req)),
  );
}

export async function authorizeFarm(req: Request, res: Response, farmerId: number): Promise<boolean> {
  const [farm] = await db.select().from(farmersTable).where(eq(farmersTable.id, farmerId));
  if (!farm) {
    res.status(404).json({ error: "Farmer not found" });
    return false;
  }
  // Registration/verified operator linking is the source of ownership. A
  // farmerId order-management grant alone does not claim a farm.
  if (!req.farmAdmin && farm.userId !== req.dbUser!.id) {
    res.status(403).json({ error: "Farm ownership required" });
    return false;
  }
  return true;
}
