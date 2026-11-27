-- Additive only. Never infer ownership from contact email.
CREATE TABLE IF NOT EXISTS order_ownership_recoveries (
  id serial PRIMARY KEY,
  order_id integer NOT NULL,
  buyer_user_id varchar(255) NOT NULL,
  operator_user_id varchar NOT NULL,
  operator_clerk_id varchar NOT NULL,
  verification_method varchar(40) NOT NULL,
  evidence_reference varchar(200) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_ownership_recoveries_order_id_unique UNIQUE (order_id),
  CONSTRAINT order_ownership_recoveries_order_id_orders_id_fk
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT,
  CONSTRAINT order_recovery_verification_method_check
    CHECK (verification_method IN ('receipt_verified', 'payment_record_verified'))
);
