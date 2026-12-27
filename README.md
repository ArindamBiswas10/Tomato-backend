# Tomato: Food Delivery Dispatch Backend

A backend for a one-city food delivery service handling ~50,000 orders a day. When food is ready, the nearest free rider is offered the order within seconds. No order is ever assigned to two riders, no rider ever holds more orders than their capacity, and customers watch the rider move live with an ETA.

| | |
|---|---|
| **Live API** | https://13-235-191-150.sslip.io |
| **Interactive docs (OpenAPI)** | https://13-235-191-150.sslip.io/docs |
| **Stack** | Node.js , TypeScript, Express, PostgreSQL 16, Redis 7, BullMQ, Docker Compose |

---

## Contents

1. [Architecture](#architecture)
2. [Quick start](#quick-start)
3. [Configuration](#configuration)
4. [API reference](#api-reference)
5. [Order lifecycle](#order-lifecycle)
6. [How dispatch works](#how-dispatch-works)
7. [Guarantees and how each is enforced](#guarantees-and-how-each-is-enforced)
8. [Rider locations](#rider-locations)
9. [Live tracking and ETA](#live-tracking-and-eta)
10. [Payments](#payments)
11. [AI support](#ai-support)
12. [Testing](#testing)
13. [Deployment](#deployment)
14. [Project structure](#project-structure)
15. [Limitations and next steps](#limitations-and-next-steps)

---

## Architecture

One codebase, deployed as two processes (API and worker) next to PostgreSQL and Redis.

```mermaid
flowchart LR
    C[Customer app] -->|REST + SSE| API
    R[Rider app] -->|REST, ping every 5s| API
    X[Restaurant app] -->|REST| API
    P[Payment provider] -->|signed webhook| API

    API[API process<br/>Express] --> PG[(PostgreSQL<br/>source of truth)]
    API --> RD[(Redis<br/>GEO + queue)]
    API -->|enqueue on READY| Q{{BullMQ queue}}
    Q --> W[Worker process<br/>dispatch + sweeper]
    W --> PG
    W --> RD
```

**Why this shape**

- **Dispatch never runs inside an HTTP request.** Marking an order READY only enqueues a job. The worker does the matching, so a slow or failing dispatch never blocks the restaurant's request.
- **PostgreSQL decides, Redis suggests.** Redis answers "who is near this restaurant?" quickly. The actual assignment happens inside a PostgreSQL transaction, so even stale Redis data can never cause a double assignment.
- **The worker is a separate process** that can be scaled or restarted independently of the API.

---

## Quick start

Requirements: Docker, Node.js 20+.

```bash
git clone https://github.com/ArindamBiswas10/Tomato-backend.git
cd Tomato-backend

cp .env.example .env              # then edit values, see Configuration
docker compose up -d              # PostgreSQL + Redis
docker compose exec -T db psql -U postgres -d tomato < db/schema.sql

npm install
npx tsx src/server.ts             # terminal 1: API on :3000
npx tsx src/worker.ts             # terminal 2: dispatch worker
```

Check it works:

```bash
curl localhost:3000/health
# {"success":true,"message":"Tomato Backend is running!"}
```

Open http://localhost:3000/docs for the interactive API documentation.

### Run everything in containers

```bash
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env
docker compose -f docker-compose.prod.yml up -d --build
```

This starts `api` (port 80), `worker`, `db` and `redis`. `db/schema.sql` is applied automatically the first time the database volume is created.

---

## Configuration

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `REDIS_URL` | yes | Redis connection string |
| `JWT_SECRET` | yes | Secret used to sign JWTs |
| `WEBHOOK_SECRET` | yes | Shared secret for payment webhook signatures |
| `ENABLE_EVAL` | no | `true` mounts `POST /api/eval/actors` (test hook). Default off |
| `PORT` | no | API port, default `3000` |
| `ANTHROPIC_API_KEY` | no | Enables LLM phrasing for support answers. Without it, rule-based answers are used |
| `ANTHROPIC_MODEL` | no | Model used when the key is set |

The app refuses to start if a required variable is missing, so misconfiguration shows up at deploy time rather than on a random request.

---

## API reference

All endpoints are documented with schemas at `/docs` (raw spec at `/openapi.json`). Every error uses one format:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "ACCEPTED -> DELIVERED is not allowed", "details": null } }
```

| Method | Path | Role | Purpose |
|---|---|---|---|
| POST | `/api/auth/signup` | public | Create a customer account |
| POST | `/api/auth/login` | public | Get a JWT |
| GET | `/api/auth/me` | any | Current user |
| POST | `/api/orders` | customer | Create an order. Requires `Idempotency-Key` header |
| GET | `/api/orders/:id` | participant | Order (`id`, `status`, `total`, ...) |
| POST | `/api/orders/:id/status` | role-dependent | Move the order to a new status |
| GET | `/api/orders/:id/track` | participant | Live tracking (Server-Sent Events) |
| POST | `/api/riders/:id/location` | rider (self) | Location ping |
| GET | `/api/riders/:id/offers` | rider (self) | Pending offers |
| POST | `/api/riders/:id/offers/:offerId/accept` | rider (self) | Accept an offer |
| POST | `/api/payments/webhook` | provider | Signed payment events |
| POST | `/api/support/ask` | customer, admin | Ask about an order |
| GET | `/api/support/delays` | admin | Delay reason breakdown for active orders |
| POST | `/api/eval/actors` | test hook | Create riders, restaurants and customers with tokens |

Roles: `customer`, `restaurant`, `rider`, `admin`. Signup only ever creates customers; other roles are created by the test hook or by an admin.

### Example: place an order

```bash
curl -X POST https://13-235-191-150.sslip.io/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: order-2026-12-27-001" \
  -H "Content-Type: application/json" \
  -d '{
        "restaurant_id": "<restaurant uuid>",
        "items": [{ "name": "Pizza", "price_cents": 25000, "qty": 2 }],
        "drop": { "lat": 26.91, "lng": 94.61 }
      }'
```

Sending the same request again with the same `Idempotency-Key` returns the original order (HTTP 200) instead of creating a second one (HTTP 201). The total is always computed by the server from the items.

### Example: stream tracking events

```bash
curl -N "https://13-235-191-150.sslip.io/api/orders/$ORDER_ID/track" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"
```

Browsers using `EventSource` cannot set headers, so `?token=<jwt>` is also accepted.

### Test hook: `POST /api/eval/actors`

Enabled only when `ENABLE_EVAL=true`.

```bash
curl -X POST https://13-235-191-150.sslip.io/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders": 5, "restaurants": 2, "customers": 3,
       "near": {"lat": 26.9, "lng": 94.6}, "rider_capacity": 2}'
```

Returns `{ riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}] }`. Restaurants are scattered within about 2 km of `near`. Everything is created in one transaction.

---

## Order lifecycle

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: restaurant (only after payment)
    ACCEPTED --> READY: restaurant (triggers dispatch)
    READY --> PICKED_UP: assigned rider
    PICKED_UP --> DELIVERED: assigned rider
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    READY --> CANCELLED
    DELIVERED --> [*]
    CANCELLED --> [*]
```

- Cancellation is allowed until pickup (customer, restaurant or admin). Cancelling an order that has a rider frees that rider's capacity in the same transaction.
- An illegal move (for example `ACCEPTED -> DELIVERED`) returns `409 ILLEGAL_TRANSITION`. A legal move by the wrong role returns `403`. Accepting an unpaid order returns `409 PAYMENT_REQUIRED`.
- A status change is a single atomic statement: `UPDATE orders SET status = $new WHERE id = $id AND status = $old`. If two requests race (say READY and CANCELLED), exactly one wins and the other gets `409 STATE_CHANGED`.

---

## How dispatch works

```mermaid
sequenceDiagram
    participant Rest as Restaurant
    participant API
    participant Q as BullMQ
    participant W as Worker
    participant RD as Redis
    participant PG as PostgreSQL
    participant Rider

    Rest->>API: POST /orders/:id/status READY
    API->>PG: UPDATE status (commit)
    API->>Q: enqueue dispatch(orderId)
    API-->>Rest: 200
    Q->>W: job
    W->>RD: nearest online riders (GEOSEARCH, last seen < 60s)
    W->>PG: pick first rider with spare capacity, INSERT offer (30s)
    Rider->>API: GET /riders/:id/offers
    Rider->>API: POST /offers/:offerId/accept
    API->>PG: one transaction: offer + order + capacity
    API-->>Rider: 200 assigned (or 409)
    Note over W,PG: every 2s the sweeper expires old offers and re-queues unassigned READY orders
```

1. **Candidates:** riders within 5 km of the restaurant, ordered by distance, who pinged in the last 60 seconds.
2. **Filter:** riders with spare capacity (`active_orders` plus pending offers below `capacity`) who have not already been offered this order.
3. **Offer:** the nearest eligible rider gets an offer that expires in 30 seconds.
4. **Timeout:** the sweeper marks expired offers and re-queues the order, so the next rider is tried. This also recovers from a crashed worker or an empty rider pool.
5. **Accept:** one transaction performs three conditional updates (see below). If any fails, nothing changes.

---

## Guarantees and how each is enforced

| Guarantee | Mechanism |
|---|---|
| One pending offer per order | Partial unique index: `UNIQUE (order_id) WHERE status = 'pending'`. Two workers inserting at once: one insert fails |
| Never offered to the same rider twice | `UNIQUE (order_id, rider_id)` on offers |
| One rider per order | `UPDATE orders SET rider_id = $r WHERE id = $o AND rider_id IS NULL AND status = 'READY'`. The loser sees zero rows updated |
| Never over capacity | `UPDATE riders SET active_orders = active_orders + 1 WHERE user_id = $r AND active_orders < capacity`, backed by `CHECK (active_orders <= capacity)` |
| Late accept is rejected | The accept query requires `status = 'pending' AND expires_at > now()`, evaluated on the database clock, so it holds whether or not the sweeper has run. Result: `409 OFFER_EXPIRED` |
| No duplicate orders | Primary key on `(user_id, idempotency_key)` acts as the lock |
| Webhooks processed once | Primary key on the payment event id |

**What happens when a rider accepts after the timeout?** Rider A's 30 seconds pass and the order is offered to rider B. At second 31, A's accept arrives. The first statement of the accept transaction looks for a pending, unexpired offer for A, finds none, and the request fails with `409 OFFER_EXPIRED`. The order stays with B. A's request cannot change anything, because the server's clock decides, not the rider's.

**A note on `RIDER_FULL`.** The capacity check when creating an offer is a soft filter (several workers can see the same free slot at once). The atomic update in the accept transaction is the real guarantee. In the worst case a rider is offered one order too many, the extra accept gets `409 RIDER_FULL`, and the order is immediately re-queued for the next rider. Correctness is unaffected; the cost is one wasted offer.

---

## Rider locations

Riders ping every 5 seconds. Only the latest position matters, so pings never touch PostgreSQL.

- `riders:geo`: a Redis GEO set with each rider's latest position (`GEOSEARCH` finds riders near a point).
- `riders:seen`: a sorted set with each rider's last ping time.
- Each ping is `GEOADD` + `ZADD` in one pipeline (one network round trip, both `O(log N)`).
- **Offline detection:** a rider silent for 60 seconds is excluded from every nearest-rider query, and the sweeper removes them from both sets.
- A rider can only update their own location.

**How location writes scale.** 5,000 riders pinging every 5 seconds is about 1,000 writes per second, which is comfortable for one Redis instance. PostgreSQL would be the first thing to fall over if every ping were a row write, which is why it is not used here. Beyond one city, shard keys per city.

---

## Live tracking and ETA

`GET /api/orders/:id/track` uses Server-Sent Events (a long-lived HTTP response; simpler than WebSockets since the customer only listens).

```
event: update
data: {"order_id":"...","status":"READY","rider_id":"...","rider_location":{"lat":26.9,"lng":94.6},"eta_seconds":294}
```

- An `update` is sent immediately on connect and again whenever the status, rider location or ETA changes. `done` is sent when the order is DELIVERED or CANCELLED.
- A heartbeat comment is sent every 15 seconds so proxies keep the connection open.
- **ETA** = remaining distance / 20 km/h. Before pickup it covers rider to restaurant plus restaurant to customer; after pickup, rider to customer. It shrinks as the rider moves.
- Access is limited to the order's customer, restaurant, assigned rider and admins.

---

## Payments

`POST /api/payments/webhook` accepts `{ id, type: "payment.succeeded", data: { order_id, amount } }` with header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.

- The signature is computed over the **raw request body**, so this route is mounted before the JSON parser.
- Compared with `timingSafeEqual` to avoid timing leaks.
- Timestamps more than 5 minutes old are rejected (`STALE_SIGNATURE`), which stops replays of captured requests.
- Forged or malformed signatures return `401 INVALID_SIGNATURE`.
- The event id is claimed in the same transaction that marks the order paid, so a redelivered event returns `200 {"duplicate": true}` and changes nothing.
- The amount must equal the order total. The order row is locked (`FOR UPDATE`) while it is marked paid.
- The restaurant can only move an order to ACCEPTED after payment has succeeded.

Signing an event yourself:

```bash
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"'$ORDER'","amount":50000}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST localhost:3000/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -d "$BODY"
```

---

## AI support

`POST /api/support/ask` with `{ "question": "...", "order_id": "..." }` (the order id is optional for customers; the latest order is used).

Answers are grounded in real data:

1. **Tools** read the order's facts from PostgreSQL and Redis: status, payment, rider location and last-seen time, offer history, ETA, order age.
2. A **delay classifier** turns those facts into a reason code for ops: `AWAITING_PAYMENT`, `RESTAURANT_DELAY`, `OFFER_PENDING`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_ACCEPTING`, `RIDER_OFFLINE`, `RIDER_EN_ROUTE`, `ON_TIME`, `COMPLETED`, `CANCELLED`.
3. The **answer** is generated from those facts. With `ANTHROPIC_API_KEY` set, a model phrases it using the same tools (the tools take no arguments and are bound to an order the server has already authorized, so the model cannot look at anyone else's order). Without a key, or if the call fails, a rule-based answer is returned. The response says which was used in `source`.

An unknown or someone else's order returns `404`, so nothing is invented. `GET /api/support/delays` (admin) returns a count per reason and the list of delayed orders.

---

## Testing

The scripts run against any base URL. For a deployed instance, replace the host, e.g.:

```bash
sed 's#http://localhost:3000#https://13-235-191-150.sslip.io#' scripts/test-flow.sh | bash
```

| Script | What it checks |
|---|---|
| `scripts/test-orders.sh` | Idempotent order creation (same key twice gives the same order) |
| `scripts/test-flow.sh` | Payment webhook (forged, stale, replayed), state machine (illegal and forbidden moves), cancellation |
| `scripts/test-location.sh` | Location ping validation, ownership and authentication |
| `scripts/test-dispatch.sh` | Offer, accept, double accept, tracking stream, support answers |
| `npx tsx scripts/test-race.ts` | Concurrency: 10 orders become READY at once against 4 riders of capacity 2 |

**Race test result** (local and on the deployed instance): exactly 8 accepts succeed (4 riders x capacity 2), the rest are rejected with `RIDER_FULL`, and two SQL checks come back empty: no rider holds more than 2 active orders, and no order has more than one accepted offer.

---

## Deployment

The live instance runs on AWS EC2 (Ubuntu) with Docker Compose and an Elastic IP.

```bash
git pull
docker compose -f docker-compose.prod.yml up -d --build
```

- `api` is published on port 80; PostgreSQL and Redis are only reachable inside the Docker network.
- `ENABLE_EVAL=true` and the webhook secret are set in `docker-compose.prod.yml` for the evaluation hooks. Disable `ENABLE_EVAL` for a real production deployment.
- `restart: unless-stopped` brings services back after a crash or reboot.

---

## Project structure

```
db/schema.sql            tables, constraints and the partial unique index
src/
  server.ts              API entry point
  worker.ts              dispatch worker and sweeper entry point
  app.ts                 middleware and route wiring (order matters)
  config.ts, db.ts       env loading, pg pool and tx() helper
  redis.ts
  common/                errors, auth (JWT + roles), async wrapper
  modules/
    auth/ orders/ payments/ riders/ dispatch/ tracking/ support/ eval/
  docs/openapi.ts        OpenAPI specification served at /docs
scripts/                 test and simulation scripts
```

---

## Limitations and next steps

- **Tracking** polls PostgreSQL once a second per connection. At scale, publish location and status changes on Redis pub/sub instead.
- **Dispatch retries** use a 2-second sweeper. Delayed BullMQ jobs would make retries event-driven.
- **ETA** uses straight-line distance and a fixed speed; a routing service would be more accurate.
- **Delay classification** uses order age because per-transition timestamps are not stored yet; storing them would make the reasons exact.
- **Dispatch policy** is nearest-first with a fixed 5 km radius. Surge-aware assignment and batching two orders on one route are natural extensions that the transactional accept path already supports.
- **Rate limiting** is not implemented yet.
- The API is served over plain HTTP; put a TLS terminator (load balancer or Caddy) in front for real use.

.env.example (commit it, with no real secrets):

DATABASE_URL=postgres://postgres:tomato@localhost:5432/tomato
REDIS_URL=redis://localhost:6379
JWT_SECRET=change-me
WEBHOOK_SECRET=whsec_aiopen_r2_test
ENABLE_EVAL=true
PORT=3000
# Optional: enables LLM phrasing for support answers
# ANTHROPIC_API_KEY=key

## Test logins

Signup creates customers. For every other role use the test hook (`ENABLE_EVAL=true`):

    curl -X POST https://13-235-191-150.sslip.io/api/eval/actors -H "Content-Type: application/json" \
      -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":26.9,"lng":94.6},"rider_capacity":2}'

The response contains a ready-to-use JWT for each actor. Use it as `Authorization: Bearer <token>`.

## Feature status

| Area | Status |
|---|---|
| Auth and roles (JWT), validation, one error format | Done |
| Order state machine, idempotent creation | Done |
| Rider location ingestion, offline detection | Done |
| Dispatch (offers, 30s timeout, capacity, no double assignment) | Done |
| Live tracking (SSE) with ETA | Done |
| Payments (signed webhook, replay protection) | Done |
| AI support and delay classification | Done (rule-based; LLM phrasing optional) |
| Dispatch race tests | Done (`scripts/test-race.ts`) |
| Load simulator (100 riders, 300 orders) | Done (`scripts/simulate.ts`), results below |
| Bonus: rate limiting | Done |
| Bonus: surge-aware assignment, batching | Not implemented |

**Load test** (deployed server, 100 riders, 300 orders over 2 minutes): 300 orders delivered, 0 riders over capacity, 0 double acceptances, assignment latency p50 0.55 s and p95 1.0 s.

## AI usage log

I used Claude (Anthropic) as a pair-programming assistant throughout this project.

- **Design:** discussed the architecture, the double-assignment strategy and the data model.
- **Code:** Claude drafted most modules; I typed or pasted them, ran them, and debugged wiring and deployment issues.
- **Docs:** README, ARCHITECTURE and the OpenAPI spec were drafted with Claude and then edited by me.
- **Verification:** I ran each script in `scripts/` against local and deployed instances and checked the database directly for over-capacity riders and double-accepted orders.
- **Runtime AI:** the support endpoint works without an LLM; with an API key it uses a model that only sees tool results.