# Architecture

This document explains how Tomato is put together, what the data model looks like, and why each major decision was made. For setup and API usage see [README.md](README.md).

## 1. System diagram

```mermaid
flowchart LR
    subgraph Clients
      C[Customer]
      X[Restaurant]
      R[Rider]
      P[Payment provider]
    end

    C -->|REST, SSE| API
    X -->|REST| API
    R -->|REST, ping every 5s| API
    P -->|signed webhook| API

    subgraph Deployable["One repo, two processes"]
      API[API process<br/>Express]
      W[Worker process<br/>dispatch + sweeper]
    end

    API -->|transactions| PG[(PostgreSQL)]
    API -->|GEOADD, ZADD| RD[(Redis)]
    API -->|enqueue on READY| Q{{BullMQ queue<br/>in Redis}}
    Q --> W
    W -->|offers, expiry| PG
    W -->|GEOSEARCH| RD
```

| Component | Responsibility |
|---|---|
| **API process** (`src/server.ts`) | Auth, validation, orders and state machine, payment webhook, rider pings, SSE tracking, support. Never performs dispatch matching. |
| **Worker process** (`src/worker.ts`) | Consumes dispatch jobs, creates offers, and runs a 2-second sweeper (expire offers, re-queue unassigned READY orders, drop offline riders). |
| **PostgreSQL** | System of record. All assignment decisions are made inside its transactions. |
| **Redis** | Latest rider positions (GEO), last-seen times, the job queue, and rate-limit counters. Losing it never corrupts an assignment. |

## 2. Data model

```mermaid
erDiagram
    users ||--o| riders : "is a"
    users ||--o| restaurants : "is a"
    users ||--o{ orders : "places (customer_id)"
    restaurants ||--o{ orders : "receives"
    riders ||--o{ orders : "delivers (rider_id, nullable)"
    orders ||--o{ offers : "offered via"
    riders ||--o{ offers : "receives"
    users ||--o{ idempotency_keys : "owns"
    orders ||--o| idempotency_keys : "created by"

    users {
      uuid id PK
      text email UK
      text password_hash
      text role "customer | restaurant | rider | admin"
    }
    riders {
      uuid user_id PK
      int capacity
      int active_orders "CHECK 0 <= active_orders <= capacity"
    }
    restaurants {
      uuid user_id PK
      text name
      float lat
      float lng
    }
    orders {
      uuid id PK
      uuid customer_id FK
      uuid restaurant_id FK
      uuid rider_id FK "NULL until assigned"
      text status "PLACED ACCEPTED READY PICKED_UP DELIVERED CANCELLED"
      bool paid
      int total_cents
      float drop_lat
      float drop_lng
      timestamptz created_at
    }
    offers {
      uuid id PK
      uuid order_id FK
      uuid rider_id FK
      text status "pending | accepted | expired"
      timestamptz expires_at
    }
    idempotency_keys {
      uuid user_id PK
      text key PK
      uuid order_id
    }
    payment_events {
      text id PK "webhook event id"
    }
```

**Constraints that carry the correctness guarantees**

| Constraint | What it guarantees |
|---|---|
| `UNIQUE (order_id) WHERE status = 'pending'` on `offers` | At most one live offer per order, even with several workers |
| `UNIQUE (order_id, rider_id)` on `offers` | A rider is never offered the same order twice |
| `CHECK (active_orders >= 0 AND active_orders <= capacity)` on `riders` | Capacity cannot be exceeded even if application code has a bug |
| `PRIMARY KEY (user_id, key)` on `idempotency_keys` | Duplicate or concurrent order creation returns the same order |
| `PRIMARY KEY (id)` on `payment_events` | A webhook event is applied once |

**Redis keys**

- `riders:geo`: GEO set of each rider's latest position.
- `riders:seen`: sorted set of each rider's last ping time (milliseconds); offline means older than 60 seconds.
- `rl:*`: rate-limit counters with a 60-second expiry.
- BullMQ keys for the `dispatch` queue.

## 3. Consistency model

- **One rule everywhere: check and write in a single statement.** State changes, offer acceptance, capacity and rider assignment are all conditional `UPDATE ... WHERE <precondition>` statements, and the code inspects the number of rows affected. There are no read-then-write sequences.
- **PostgreSQL decides, Redis suggests.** Candidate riders come from Redis, which may be slightly stale. Every candidate is re-validated by the database when it matters, so stale Redis data costs at most a wasted offer.
- **The database clock is the clock.** Offer expiry compares `expires_at` with `now()` in SQL, so rider or server clock skew cannot revive an expired offer.
- **Side effects happen after commit.** Enqueueing dispatch occurs after the READY transaction commits, so the worker never sees an order before it is READY.

## 4. Key flows

**Order to delivery**
1. Customer creates an order (idempotent). 2. The payment webhook marks it paid. 3. The restaurant moves it to ACCEPTED, then READY. 4. READY enqueues a dispatch job. 5. The worker creates a 30-second offer for the nearest eligible rider. 6. The rider accepts in one transaction. 7. The rider moves the order to PICKED_UP, then DELIVERED, which frees capacity.

**Accept transaction** (all or nothing)
1. Offer is still pending and unexpired. 2. Order is still READY and unassigned. 3. Rider has spare capacity. Any failure rolls back everything, and the offer is expired and the order re-queued for the next rider.

**Timeout path.** The sweeper marks overdue offers expired and re-queues READY orders with no pending offer. A late accept fails at step 1 of the accept transaction regardless of whether the sweeper has run.

## 5. Trade-offs

| Decision | Alternative considered | Why this way | Cost |
|---|---|---|---|
| Postgres transactions for assignment | Redis locks (SETNX) or Lua scripts | The order, offer and capacity rows already live in Postgres, so one transaction covers all three with no second source of truth to keep in sync | Dispatch throughput is bounded by Postgres; fine for one city |
| Redis GEO for locations | PostGIS | Pings are overwrite-only and very frequent; Redis handles them in O(log N) with no row churn | Positions are not durable; a Redis flush means riders re-ping within 5 seconds |
| Separate worker process and queue | Dispatch inside the API request | Restaurant requests stay fast, failures are isolated, workers scale independently | One more process to deploy and monitor |
| 2-second sweeper for retries | Delayed BullMQ jobs per offer | Simple and self-healing: it also recovers from worker crashes and empty rider pools | Polling load grows with the number of unassigned orders |
| Soft capacity check at offer time | Reserve capacity when offering | Reserving would lock capacity while offers may expire unanswered | Occasionally an extra offer is made and rejected with `RIDER_FULL` |
| SSE for tracking | WebSocket | Customers only receive updates; SSE is plain HTTP, simpler and proxy-friendly | One-way only; `EventSource` cannot set headers, hence `?token=` |
| Each SSE connection polls once a second | Redis pub/sub fan-out | Simplest correct implementation | Does not scale to many thousands of viewers; pub/sub is the next step |
| Fixed-window rate limit keyed by user | Per-IP limit | Simulated riders share an IP; limits per user avoid punishing them | Fixed windows allow short bursts at window edges |
| Straight-line ETA at 20 km/h | Routing API | No external dependency, good enough to show a shrinking ETA | Inaccurate in real road networks |
| Rule-based support answers with optional LLM phrasing | LLM-only | Grounded by construction and works without a key; the LLM only rephrases facts returned by tools | Less conversational without a key |
| Nearest-first, fixed 5 km radius | Scoring by load, surge, ETA | Predictable and easy to reason about | Ignores rider load and local demand |

## 6. Failure modes

| Failure | Behaviour |
|---|---|
| Worker crashes mid-dispatch | The sweeper re-queues any READY order without a pending offer within 2 seconds of the next sweep |
| Redis unavailable | Rate limiting fails open; location pings and dispatch candidate search fail until it returns; no assignment can become inconsistent because Postgres makes the decision |
| Rider goes silent | After 60 seconds they are excluded from matching and removed from Redis; their pending offer expires on its own |
| Rider accepts after timeout | `409 OFFER_EXPIRED`, with no state change |
| Duplicate or replayed webhook | Event id already claimed: `200` with `duplicate: true`, no change. Old timestamps are rejected |
| Client retries order creation | Same `Idempotency-Key` returns the original order |
| Two requests change the same order simultaneously | One wins; the other receives `409 STATE_CHANGED` |

## 7. Scaling notes

These are estimates, not measurements. 50,000 orders a day averages about 0.6 orders per second; a lunch or dinner peak of 10x is roughly 6 per second, which is small for PostgreSQL. The hot path is rider pings: 5,000 active riders pinging every 5 seconds is about 1,000 Redis writes per second, which a single Redis instance handles. The first things to change at larger scale are tracking fan-out (Redis pub/sub instead of per-connection polling) and the sweeper (event-driven retries instead of scanning).

## 8. Possible extensions

- Surge-aware assignment, using demand and supply counts per zone when ranking riders.
- Batching a second order onto a rider's route: the accept transaction already enforces capacity, so the main work is the matching logic.
- Per-transition timestamps, so delay reasons can be computed exactly.
- TLS termination in front of the API.