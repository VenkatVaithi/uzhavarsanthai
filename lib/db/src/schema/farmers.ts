import { pgTable, serial, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { usersTable } from "./auth";

export const farmersTable = pgTable("farmers", {
  id: serial("id").primaryKey(),
  // Legacy farms stay unclaimed; never infer ownership from names or email.
  userId: varchar("user_id").unique().references(() => usersTable.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  bio: text("bio"),
  location: text("location").notNull(),
  imageUrl: text("image_url"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertFarmerSchema = createInsertSchema(farmersTable).omit({ id: true, createdAt: true });
export type InsertFarmer = z.infer<typeof insertFarmerSchema>;
export type Farmer = typeof farmersTable.$inferSelect;
