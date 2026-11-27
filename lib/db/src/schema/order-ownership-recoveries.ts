import { pgTable, serial, integer, varchar, timestamp, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { ordersTable } from "./orders";

// No user FKs: deleting an account must not erase the attribution/evidence.
// RESTRICT protects evidence from accidental order deletion. No update/delete API.
export const orderOwnershipRecoveriesTable = pgTable("order_ownership_recoveries", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().unique()
    .references(() => ordersTable.id, { onDelete: "restrict" }),
  buyerUserId: varchar("buyer_user_id", { length: 255 }).notNull(),
  operatorUserId: varchar("operator_user_id").notNull(),
  operatorClerkId: varchar("operator_clerk_id").notNull(),
  verificationMethod: varchar("verification_method", { length: 40 }).notNull(),
  evidenceReference: varchar("evidence_reference", { length: 200 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("order_recovery_verification_method_check",
    sql`${table.verificationMethod} IN ('receipt_verified', 'payment_record_verified')`),
]);

export const insertOrderOwnershipRecoverySchema = createInsertSchema(orderOwnershipRecoveriesTable)
  .omit({ id: true, createdAt: true });
export type InsertOrderOwnershipRecovery = z.infer<typeof insertOrderOwnershipRecoverySchema>;
export type OrderOwnershipRecovery = typeof orderOwnershipRecoveriesTable.$inferSelect;
