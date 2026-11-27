import pg from "pg";

// Additive, repeatable migration: no updates, deletions, or guessed ownership.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
const url = new URL(process.env.DATABASE_URL);
if (process.env.NODE_ENV === "production") url.searchParams.set("sslmode", "verify-full");
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("ALTER TABLE farmers ADD COLUMN IF NOT EXISTS user_id varchar");
  await client.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'farmers_user_id_users_id_fk'
          AND conrelid = 'farmers'::regclass
      ) THEN
        ALTER TABLE farmers ADD CONSTRAINT farmers_user_id_users_id_fk
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'farmers_user_id_unique'
          AND conrelid = 'farmers'::regclass
      ) THEN
        ALTER TABLE farmers ADD CONSTRAINT farmers_user_id_unique UNIQUE (user_id);
      END IF;
    END $$;
  `);
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
