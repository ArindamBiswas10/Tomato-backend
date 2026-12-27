# Tomato: Food Delivery Dispatch Backend

Live: http://13.235.191.150 (API docs: http://13.235.191.150/docs)

Node.js, TypeScript, Express, PostgreSQL, Redis, BullMQ. One codebase, two processes: the API and a dispatch worker.

## Architecture

- **API** (`src/server.ts`): auth, orders, payments webhook, rider locations, tracking (SSE), support.
- **Worker** (`src/worker.ts`): dispatch runs here, never inside an HTTP request. An order becoming READY enqueues a BullMQ job. A 2-second sweeper expires offers, retries unassigned READY orders and drops offline riders.
- **PostgreSQL**: source of truth for orders, offers and rider capacity.
- **Redis**: rider locations (GEO + last-seen sorted set) and the job queue.

## Run locally

    docker compose up -d
    docker compose exec -T db psql -U postgres -d tomato < db/schema.sql
    cp .env.example .env
    npm install
    npx tsx src/server.ts      # terminal 1
    npx tsx src/worker.ts      # terminal 2

Production: `docker compose -f docker-compose.prod.yml up -d --build` (api, worker, db, redis).

## API contract

| Method | Path | Notes |
|---|---|---|
| POST | /api/auth/signup, /api/auth/login | JWT; signup creates customers only |
| POST | /api/orders | Requires `Idempotency-Key` header |
| GET | /api/orders/:id | |
| POST | /api/orders/:id/status | Legal transitions only |
| GET | /api/orders/:id/track | Server-Sent Events, `?token=` also accepted |
| POST | /api/riders/:id/location | Ping every 5s |
| GET | /api/riders/:id/offers | |
| POST | /api/riders/:id/offers/:offerId/accept | |
| POST | /api/payments/webhook | HMAC-signed |
| POST | /api/support/ask | Grounded answers and delay classification |
| POST | /api/eval/actors | Test hook, enabled with `ENABLE_EVAL=true` |

Errors always look like `{ "error": { "code", "message", "details" } }`. Full schema at `/docs`.

### Tracking events
`GET /api/orders/:id/track` streams `event: update` with `{status, rider_id, rider_location, eta_seconds}` whenever something changes, and `event: done` when the order is DELIVERED or CANCELLED. ETA = remaining distance / 20 km/h (restaurant leg included before pickup).

## Design decisions

**State machine.** PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, with cancellation before pickup. A status change is one statement: `UPDATE ... WHERE id = $1 AND status = $old`. If it matches zero rows, someone else moved the order first and we return 409. ACCEPTED requires payment.

**Idempotent order creation.** The `(user_id, key)` primary key acts as the lock. The first request creates the order; any repeat (even a concurrent one) returns the same order.

**No double assignment.** Three layers, all in PostgreSQL:
1. A partial unique index allows one pending offer per order.
2. Accepting runs in one transaction: offer still pending and not expired (database clock), `UPDATE orders SET rider_id ... WHERE rider_id IS NULL`, and `UPDATE riders SET active_orders = active_orders + 1 WHERE active_orders < capacity`.
3. A `CHECK (active_orders <= capacity)` constraint as a backstop.

**Accept after timeout.** The accept query requires `expires_at > now()` using the database clock, so a late accept gets `409 OFFER_EXPIRED` whether or not the sweeper has run.

**Location writes.** A ping is `GEOADD` + `ZADD` in one Redis pipeline; PostgreSQL is not touched. Riders silent for 60 seconds are filtered out of nearest-rider queries and removed by the sweeper. Roughly 1,000 writes per second for 5,000 riders is well within one Redis.

**Payments.** HMAC-SHA256 over `"<t>.<raw body>"`, compared in constant time, 5-minute timestamp tolerance, event id claimed in the same transaction that marks the order paid, amount must match the order total.

**AI support.** `POST /api/support/ask` answers only from tool results (order facts from PostgreSQL and Redis, plus a rule-based delay classifier). It works without an API key (`source: rules`); with `ANTHROPIC_API_KEY` set it lets the model phrase the answer using the same tools, and falls back to rules on any failure. `GET /api/support/delays` (admin) gives ops a breakdown of delay reasons.

## Tests and scripts

    bash scripts/test-flow.sh       # state machine, idempotency, payment webhook
    bash scripts/test-dispatch.sh   # dispatch, accept, tracking, support
    npx tsx scripts/test-race.ts    # 10 orders vs 4 riders (capacity 2): expect 8 accepts, no double assignment

## Known limitations

- Tracking polls the database every second per connection; Redis pub/sub is the next step at scale.
- ETA uses straight-line distance at a fixed speed.
- The offer-time capacity check is a soft filter. The accept transaction is the real guarantee, so the worst case is a wasted offer (`RIDER_FULL`).
- HTTP only, no TLS in front of the API.