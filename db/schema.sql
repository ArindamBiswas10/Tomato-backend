CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin'))
);

CREATE TABLE riders (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL DEFAULT 2,
  active_orders int NOT NULL DEFAULT 0,
  -- safety net: even if my code has a bug, the DB refuses overload
  CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE restaurants (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  name text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(user_id),
  rider_id uuid REFERENCES riders(user_id),      
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  paid boolean NOT NULL DEFAULT false,
  total_cents int NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES riders(user_id),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted','expired')),
  expires_at timestamptz NOT NULL,
  UNIQUE (order_id, rider_id)   -- never re-offer to the same rider
);
-- THE key line: at most ONE live offer per order, enforced by the DB
CREATE UNIQUE INDEX one_pending_offer_per_order
  ON offers(order_id) WHERE status = 'pending';

CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL,
  key text NOT NULL,
  order_id uuid,
  PRIMARY KEY (user_id, key)    -- the primary key IS the lock
);

CREATE TABLE payment_events (
  id text PRIMARY KEY           -- webhook event id; a repeat violates this
);