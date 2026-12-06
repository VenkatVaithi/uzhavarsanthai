import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, ordersTable, orderItemsTable, productsTable, orderCheckoutAttemptsTable as attempts } from "@workspace/db";
import { GetOrderResponse } from "@workspace/api-zod";
import type { z } from "zod";
import { CreateOrderBody } from "@workspace/api-zod";

export class CheckoutError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// Reserve and commit an unpaid pickup order and its replay receipt atomically.
export async function createLocalOrder(input: z.infer<typeof CreateOrderBody>, buyerUserId: string | null) {
  const { checkoutAttemptKey, ...purchase } = input;
  const scope = buyerUserId === null ? "guest" : `buyer:${buyerUserId}`;
  const keyHash = hash(checkoutAttemptKey.toLowerCase());
  const requestHash = hash(JSON.stringify(purchase));
  const match = and(eq(attempts.scope, scope), eq(attempts.keyHash, keyHash));

  return db.transaction(async tx => {
    // PostgreSQL's unique index waits for a simultaneous owner of this key.
    // A rollback releases the key; a commit makes the complete receipt visible.
    const [reservation] = await tx.insert(attempts).values({ scope, keyHash, requestHash })
      .onConflictDoNothing().returning();
    if (!reservation) {
      const [previous] = await tx.select().from(attempts).where(match);
      if (!previous || previous.requestHash !== requestHash) {
        throw new CheckoutError(409, "This checkout attempt was already used for different details. Start a new checkout attempt.");
      }
      // Fail explicitly if persisted evidence is incomplete; never create a
      // second order or reconstruct a receipt from today's mutable listings.
      return GetOrderResponse.parse(previous.receipt);
    }

    const products = await tx.select().from(productsTable)
      .where(inArray(productsTable.id, purchase.items.map(i => i.productId)));
    const productMap = new Map(products.map(p => [p.id, p]));
    let total = 0;
    for (const item of purchase.items) {
      const product = productMap.get(item.productId);
      if (!product) throw new CheckoutError(400, `Product ${item.productId} not found`);
      if (!product.inStock) throw new CheckoutError(409,
        `${product.name} is out of stock. Go back to your cart and remove it before placing your order.`);
      total += Number(product.price) * item.quantity;
    }
    const [order] = await tx.insert(ordersTable).values({
      buyerName: purchase.buyerName, buyerEmail: purchase.buyerEmail,
      buyerUserId, notes: purchase.notes, totalAmount: total.toFixed(2), status: "pending",
    }).returning();
    const items = await tx.insert(orderItemsTable).values(purchase.items.map(item => ({
      orderId: order.id, productId: item.productId,
      quantity: String(item.quantity), priceAtOrder: productMap.get(item.productId)!.price,
    }))).returning();
    const receipt = GetOrderResponse.parse({
      id: order.id, buyerName: order.buyerName, buyerEmail: order.buyerEmail,
      status: order.status, totalAmount: Number(order.totalAmount), notes: order.notes,
      createdAt: order.createdAt.toISOString(),
      items: items.map(item => ({
        productId: item.productId, productName: productMap.get(item.productId)!.name,
        quantity: Number(item.quantity), priceAtOrder: Number(item.priceAtOrder),
        unit: productMap.get(item.productId)!.unit,
      })),
    });
    await tx.update(attempts).set({ orderId: order.id, receipt }).where(match);
    return receipt;
  });
}
