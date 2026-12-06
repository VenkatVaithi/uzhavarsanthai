import { Router } from "express";
import { db } from "@workspace/db";
import { ordersTable, orderItemsTable, productsTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";
import { UpdateOrderStatusBody } from "@workspace/api-zod";
import { z } from "zod";
import { requireAuth } from "../middlewares/requireAuth";
import { requireOrderManager } from "../middlewares/requireOrderManager";
import { getAuth } from "@clerk/express";
import { canTransitionFulfillment } from "../lib/fulfillment";
import orderRecoveryRouter from "./order-recovery";

const router = Router();
router.use(orderRecoveryRouter);

async function getOrderWithItems(orderId: number) {
  const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId));
  if (!order) return null;
  const items = await db
    .select({
      productId: orderItemsTable.productId,
      productName: productsTable.name,
      quantity: orderItemsTable.quantity,
      priceAtOrder: orderItemsTable.priceAtOrder,
      unit: productsTable.unit,
    })
    .from(orderItemsTable)
    .leftJoin(productsTable, eq(orderItemsTable.productId, productsTable.id))
    .where(eq(orderItemsTable.orderId, orderId));
  return {
    id: order.id,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    status: order.status,
    totalAmount: parseFloat(order.totalAmount),
    notes: order.notes,
    createdAt: order.createdAt.toISOString(),
    items: items.map(i => ({
      productId: i.productId,
      productName: i.productName ?? null,
      quantity: parseFloat(i.quantity),
      priceAtOrder: parseFloat(i.priceAtOrder),
      unit: i.unit ?? null,
    })),
  };
}

router.get("/orders", requireAuth, async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "private, no-store");
  const orders = await db
    .select()
    .from(ordersTable)
    .where(eq(ordersTable.buyerUserId, req.dbUser!.id))
    .orderBy(ordersTable.createdAt);
  const results = await Promise.all(orders.map(o => getOrderWithItems(o.id)));
  res.json(results.filter(Boolean));
});

// Keep guest checkout, but bind signed-in purchases only to the resolved account.
router.post("/orders", async (req, res, next): Promise<void> => {
  if (getAuth(req).userId) {
    await requireAuth(req, res, next);
    return;
  }
  next();
}, async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "private, no-store");
  const schema = z.object({
    buyerName: z.string().trim().min(1).max(120),
    buyerEmail: z.string().trim().email().max(320),
    notes: z.string().max(1000).optional(),
    items: z.array(z.object({
      productId: z.number().int().positive().max(2147483647),
      quantity: z.number().int().min(1).max(999),
    })).min(1).max(100),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }

  const productIds = parsed.data.items.map(i => i.productId);
  const products = await db
    .select()
    .from(productsTable)
    .where(inArray(productsTable.id, productIds));
  const productMap = new Map(products.map(p => [p.id, p]));

  let total = 0;
  for (const item of parsed.data.items) {
    const product = productMap.get(item.productId);
    if (!product) {
      res.status(400).json({ error: `Product ${item.productId} not found` });
      return;
    }
    if (!product.inStock) {
      res.status(409).json({
        error: `${product.name} is out of stock. Go back to your cart and remove it before placing your order.`,
      });
      return;
    }
    total += parseFloat(product.price) * item.quantity;
  }

  // Never commit an order without its items. Let write/commit errors propagate
  // so a failed transaction cannot produce a success receipt.
  const order = await db.transaction(async tx => {
    const [created] = await tx.insert(ordersTable).values({
      buyerName: parsed.data.buyerName,
      buyerEmail: parsed.data.buyerEmail,
      buyerUserId: req.dbUser?.id ?? null,
      notes: parsed.data.notes,
      totalAmount: String(total.toFixed(2)),
      status: "pending",
    }).returning();

    await tx.insert(orderItemsTable).values(
      parsed.data.items.map(item => ({
        orderId: created.id,
        productId: item.productId,
        quantity: String(item.quantity),
        priceAtOrder: productMap.get(item.productId)!.price,
      }))
    );
    return created;
  });

  const result = await getOrderWithItems(order.id);
  res.status(201).json(result);
});

router.get("/orders/:id", requireAuth, async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "private, no-store");
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }
  const [ownedOrder] = await db.select().from(ordersTable).where(
    eq(ordersTable.id, id),
  );
  if (!ownedOrder || ownedOrder.buyerUserId !== req.dbUser!.id) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  res.json(await getOrderWithItems(id));
});

router.patch("/orders/:id", requireAuth, requireOrderManager, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }
  const parsed = UpdateOrderStatusBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  const manager = req.orderManager;
  if (!manager) {
    res.status(403).json({ error: "Order management access required" });
    return;
  }
  if (manager.role === "farmer") {
    const items = await db
      .select({ farmerId: productsTable.farmerId })
      .from(orderItemsTable)
      .leftJoin(productsTable, eq(orderItemsTable.productId, productsTable.id))
      .where(eq(orderItemsTable.orderId, id));

    // Status is order-wide: owning just one item must not grant control over
    // another farm's fulfillment. Empty/unresolvable orders also fail closed.
    if (!items.length || items.some(item => item.farmerId !== manager.farmerId)) {
      res.status(403).json({ error: "Order is not exclusively assigned to your farm" });
      return;
    }
  }
  const [current] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
  if (!current) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  if (!canTransitionFulfillment(current.status, parsed.data.status)) {
    res.status(409).json({ error: `Cannot change fulfillment status from ${current.status} to ${parsed.data.status}` });
    return;
  }
  if (current.status !== parsed.data.status) {
    // Compare-and-set prevents concurrent requests from reversing a newer state.
    const [updated] = await db.update(ordersTable).set({ status: parsed.data.status }).where(
      and(eq(ordersTable.id, id), eq(ordersTable.status, current.status)),
    ).returning();
    if (!updated) {
      res.status(409).json({ error: "Order status changed; reload the order before retrying" });
      return;
    }
  }
  const result = await getOrderWithItems(id);
  res.json(result);
});

export default router;
