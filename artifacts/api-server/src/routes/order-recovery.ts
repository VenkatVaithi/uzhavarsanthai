import { Router, type RequestHandler } from "express";
import { getAuth } from "@clerk/express";
import { db, ordersTable, usersTable, orderOwnershipRecoveriesTable } from "@workspace/db";
import { and, eq, isNull } from "drizzle-orm";
import {
  RecoverOrderOwnershipBody,
  RecoverOrderOwnershipParams,
  RecoverOrderOwnershipResponse,
  GetOrderOwnershipAuditParams,
  GetOrderOwnershipAuditResponse,
  GetOrderRecoveryAccessResponse,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { requireOrderManager } from "../middlewares/requireOrderManager";

const router = Router();

const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
};
const requireAdministrator: RequestHandler = (req, res, next) => {
  // A farmer's order-management grant is not an ownership-recovery grant.
  if (req.orderManager?.role !== "admin") {
    res.status(403).json({ error: "Administrator access required" });
    return;
  }
  next();
};
const recoveryAccess = [noStore, requireAuth, requireOrderManager, requireAdministrator];

router.get("/support/order-recovery/access", ...recoveryAccess, async (_req, res): Promise<void> => {
  res.json(GetOrderRecoveryAccessResponse.parse({ allowed: true }));
});

router.get("/orders/:id/ownership", ...recoveryAccess, async (req, res): Promise<void> => {
  const params = GetOrderOwnershipAuditParams.extend({
    id: GetOrderOwnershipAuditParams.shape.id.int(),
  }).safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }
  // Read ownership and its audit in one statement so conflicts aren't diagnosed
  // against two different snapshots during a concurrent assignment.
  const [record] = await db.select({
    orderId: ordersTable.id,
    buyerUserId: ordersTable.buyerUserId,
    recovery: orderOwnershipRecoveriesTable,
  }).from(ordersTable).leftJoin(
    orderOwnershipRecoveriesTable,
    eq(orderOwnershipRecoveriesTable.orderId, ordersTable.id),
  ).where(eq(ordersTable.id, params.data.id));
  if (!record) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  res.json(GetOrderOwnershipAuditResponse.parse({
    ...record,
    recovery: record.recovery ? {
      ...record.recovery, createdAt: record.recovery.createdAt.toISOString(),
    } : null,
  }));
});

router.post("/orders/:id/ownership", ...recoveryAccess, async (req, res): Promise<void> => {
  const params = RecoverOrderOwnershipParams.extend({
    id: RecoverOrderOwnershipParams.shape.id.int(),
  }).safeParse(req.params);
  const body = RecoverOrderOwnershipBody.strict().safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Invalid order ID or verification evidence" });
    return;
  }
  const operatorClerkId = getAuth(req).userId!;
  const result = await db.transaction(async (tx) => {
    // Serialize recoveries for this order; never overwrite an owner, including
    // when the same operator retries or two administrators recover concurrently.
    const [order] = await tx.select().from(ordersTable)
      .where(eq(ordersTable.id, params.data.id)).for("update");
    if (!order) return { status: 404, error: "Order not found" } as const;
    const [prior] = await tx.select().from(orderOwnershipRecoveriesTable)
      .where(eq(orderOwnershipRecoveriesTable.orderId, order.id));
    if (order.buyerUserId !== null || prior) {
      return { status: 409, error: "Order already owned or previously recovered" } as const;
    }
    const [buyer] = await tx.select().from(usersTable)
      .where(eq(usersTable.id, body.data.buyerUserId));
    if (!buyer) return { status: 404, error: "Destination local account not found" } as const;
    const [updated] = await tx.update(ordersTable).set({ buyerUserId: buyer.id }).where(
      and(eq(ordersTable.id, order.id), isNull(ordersTable.buyerUserId)),
    ).returning();
    if (!updated) return { status: 409, error: "Order ownership changed; recovery refused" } as const;
    const [audit] = await tx.insert(orderOwnershipRecoveriesTable).values({
      orderId: order.id,
      buyerUserId: buyer.id,
      operatorUserId: req.dbUser!.id,
      operatorClerkId,
      verificationMethod: body.data.verificationMethod,
      evidenceReference: body.data.evidenceReference,
    }).returning();
    // Validate before commit, so an invalid/missing audit also rolls back assignment.
    return { status: 200, audit: RecoverOrderOwnershipResponse.parse({
      ...audit, createdAt: audit.createdAt.toISOString(),
    }) } as const;
  });
  if ("error" in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.status(200).json(result.audit);
});

export default router;
