// Keep the database FK as the authority, including when checkout races a delete.
// Drizzle wraps the driver's error in `cause`; older databases may use the
// PostgreSQL-generated constraint name rather than Drizzle's default name.
export function isOrderHistoryConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const driverError = "cause" in error ? error.cause : error;
  if (typeof driverError !== "object" || driverError === null) return false;
  return "code" in driverError && driverError.code === "23503"
    && "table" in driverError && driverError.table === "order_items"
    && "constraint" in driverError
    && (driverError.constraint === "order_items_product_id_products_id_fk"
      || driverError.constraint === "order_items_product_id_fkey");
}
