import { sql } from "drizzle-orm";
import { pgTable, serial, text, numeric, integer, timestamp, varchar, index, check, jsonb, primaryKey } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { productsTable } from "./products";
import { usersTable } from "./auth";

export const ordersTable = pgTable("orders", {
  id: serial("id").primaryKey(),
  buyerName: text("buyer_name").notNull(),
  buyerEmail: text("buyer_email").notNull(),
  buyerUserId: varchar("buyer_user_id").references(() => usersTable.id, { onDelete: "set null" }),
  status: text("status").notNull().default("pending"),
  totalAmount: numeric("total_amount", { precision: 10, scale: 2 }).notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("orders_buyer_user_id_idx").on(table.buyerUserId),
  check("orders_status_supported", sql`${table.status} IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')`),
]);

export const orderItemsTable = pgTable("order_items", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().references(() => ordersTable.id, { onDelete: "cascade" }),
  // Deliberately retain NO ACTION: receipts and fulfillment authorization still
  // depend on the listing. Never cascade order items or set this reference null.
  productId: integer("product_id").notNull().references(() => productsTable.id),
  quantity: numeric("quantity", { precision: 10, scale: 3 }).notNull(),
  priceAtOrder: numeric("price_at_order", { precision: 10, scale: 2 }).notNull(),
});

// Kept independently from mutable order ownership/status and live listings.
// Guest keys are bearer capabilities; store only their hash, never the raw key.
export const orderCheckoutAttemptsTable = pgTable("order_checkout_attempts", {
  scope: text("scope").notNull(),
  keyHash: text("key_hash").notNull(),
  requestHash: text("request_hash").notNull(),
  orderId: integer("order_id").references(() => ordersTable.id),
  receipt: jsonb("receipt"),
}, table => [
  primaryKey({ columns: [table.scope, table.keyHash] }),
]);

export const insertOrderSchema = createInsertSchema(ordersTable).omit({ id: true, createdAt: true });
export type InsertOrder = z.infer<typeof insertOrderSchema>;
export type Order = typeof ordersTable.$inferSelect;
export type OrderItem = typeof orderItemsTable.$inferSelect;
