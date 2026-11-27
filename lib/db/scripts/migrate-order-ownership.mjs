import pg from "pg";

// Existing/guest orders remain unclaimed. Never infer ownership from email.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
const url = new URL(process.env.DATABASE_URL);
if (process.env.NODE_ENV === "production") url.searchParams.set("sslmode", "verify-full");
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_user_id varchar");
  await client.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'orders_buyer_user_id_users_id_fk'
          AND conrelid = 'orders'::regclass
      ) THEN
        ALTER TABLE orders ADD CONSTRAINT orders_buyer_user_id_users_id_fk
          FOREIGN KEY (buyer_user_id) REFERENCES users(id) ON DELETE SET NULL;
      END IF;
    END $$;
  `);
  await client.query("CREATE INDEX IF NOT EXISTS orders_buyer_user_id_idx ON orders (buyer_user_id)");
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
