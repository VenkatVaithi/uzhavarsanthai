import { describe, expect, it } from "vitest";
import { isOrderHistoryConflict } from "./catalog-deletion";

describe("order-history deletion conflict detection", () => {
  it.each(["order_items_product_id_products_id_fk", "order_items_product_id_fkey"])(
    "recognizes raw and Drizzle-wrapped violations of %s", constraint => {
      const error = { code: "23503", table: "order_items", constraint };
      expect(isOrderHistoryConflict(error)).toBe(true);
      expect(isOrderHistoryConflict({ cause: error })).toBe(true);
    },
  );

  it.each([
    null, undefined, "23503", new Error("Connection lost"),
    { cause: null }, { cause: "23503" },
    { code: "23505", table: "order_items", constraint: "order_items_product_id_products_id_fk" },
    { code: "23503", table: "another_table", constraint: "order_items_product_id_products_id_fk" },
    { code: "23503", table: "order_items", constraint: "another_constraint" },
  ])("does not disguise unrelated errors: %j", error => {
    expect(isOrderHistoryConflict(error)).toBe(false);
  });
});
