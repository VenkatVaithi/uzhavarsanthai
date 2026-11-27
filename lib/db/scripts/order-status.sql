-- Development migration; caller must wrap this in a transaction.
-- Block concurrent imports/writes before inspecting rows, so nothing can slip
-- between the preflight and constraint installation. Fail promptly if busy.
SET LOCAL lock_timeout = '5s';
LOCK TABLE orders IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  invalid_statuses jsonb;
BEGIN
  SELECT jsonb_agg(jsonb_build_object(
    'status', bad.status,
    'count', bad.order_count,
    'sampleOrderIds', (
      SELECT jsonb_agg(sample.id)
      FROM (
        SELECT id FROM orders
        WHERE status IS NOT DISTINCT FROM bad.status
        ORDER BY id LIMIT 10
      ) sample
    )
  ) ORDER BY bad.status NULLS FIRST)
  INTO invalid_statuses
  FROM (
    SELECT status, count(*) AS order_count
    FROM orders
    WHERE status IS NULL OR status NOT IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')
    GROUP BY status
  ) bad;

  IF invalid_statuses IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Order status migration stopped: unsupported legacy statuses exist. No orders were changed.',
      DETAIL = invalid_statuses::text,
      HINT = 'Review the listed order IDs and original fulfillment evidence with a trusted operator. Decide corrections explicitly, then rerun development setup. Never infer replacements. Supported: pending, confirmed, shipped, delivered, cancelled.';
  END IF;
END $$;

-- Recreate atomically rather than trusting a same-named but weaker constraint.
-- This is repeatable and does not rewrite any order data.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_supported;
ALTER TABLE orders ADD CONSTRAINT orders_status_supported
  CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled'));
