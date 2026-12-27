const errRef = { $ref: "#/components/schemas/Error" };
const errors = (...codes: string[]) =>
  Object.fromEntries(codes.map((c) => [c, { description: "Error", content: { "application/json": { schema: errRef } } }]));
const body = (schema: object) => ({ required: true, content: { "application/json": { schema } } });
const ok = (description: string, schema?: object) => ({
  description, ...(schema ? { content: { "application/json": { schema } } } : {}),
});
const uuid = (name: string) => ({ name, in: "path", required: true, schema: { type: "string", format: "uuid" } });
const auth = [{ bearerAuth: [] }];
const orderRef = { $ref: "#/components/schemas/Order" };

export const openapi = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Dispatch API",
    version: "1.0.0",
    description:
      "Food delivery dispatch backend. Roles: customer, restaurant, rider, admin (JWT bearer). " +
      "All errors use { error: { code, message, details } }.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
    schemas: {
      Error: {
        type: "object",
        properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, details: {} } } },
      },
      Order: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          status: { type: "string", enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] },
          total: { type: "integer", description: "cents" },
          paid: { type: "boolean" },
          restaurant_id: { type: "string" }, customer_id: { type: "string" },
          rider_id: { type: "string", nullable: true },
        },
      },
    },
  },
  paths: {
    "/health": { get: { tags: ["System"], summary: "Liveness and database check", responses: { "200": ok("Healthy") } } },

    "/api/auth/signup": { post: { tags: ["Auth"], summary: "Create a customer account",
      requestBody: body({ type: "object", required: ["email", "password"], properties: { email: { type: "string" }, password: { type: "string", minLength: 8 } } }),
      responses: { "201": ok("Token and user"), ...errors("400", "409") } } },
    "/api/auth/login": { post: { tags: ["Auth"], summary: "Log in and receive a JWT",
      requestBody: body({ type: "object", required: ["email", "password"], properties: { email: { type: "string" }, password: { type: "string" } } }),
      responses: { "200": ok("Token and user"), ...errors("400", "401") } } },
    "/api/auth/me": { get: { tags: ["Auth"], summary: "Current user", security: auth, responses: { "200": ok("User"), ...errors("401") } } },

    "/api/orders": { post: { tags: ["Orders"], summary: "Create an order (idempotent)", security: auth,
      description: "Same Idempotency-Key returns the original order (200) instead of creating a new one (201).",
      parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } }],
      requestBody: body({ type: "object", required: ["restaurant_id", "items", "drop"], properties: {
        restaurant_id: { type: "string", format: "uuid" },
        items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, price_cents: { type: "integer" }, qty: { type: "integer" } } } },
        drop: { type: "object", properties: { lat: { type: "number" }, lng: { type: "number" } } } } }),
      responses: { "201": ok("Created", orderRef), "200": ok("Replayed", orderRef), ...errors("400", "401", "403", "404") } } },
    "/api/orders/{id}": { get: { tags: ["Orders"], summary: "Get an order", security: auth, parameters: [uuid("id")],
      responses: { "200": ok("Order", orderRef), ...errors("401", "404") } } },
    "/api/orders/{id}/status": { post: { tags: ["Orders"], summary: "Move an order to a new status", security: auth, parameters: [uuid("id")],
      description: "Legal: PLACED>ACCEPTED>READY>PICKED_UP>DELIVERED; cancel before PICKED_UP. ACCEPTED needs payment. READY triggers dispatch.",
      requestBody: body({ type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] } } }),
      responses: { "200": ok("Updated order", orderRef), ...errors("400", "403", "404", "409") } } },
    "/api/orders/{id}/track": { get: { tags: ["Tracking"], summary: "Live tracking (Server-Sent Events)", security: auth, parameters: [uuid("id"),
      { name: "token", in: "query", required: false, schema: { type: "string" }, description: "JWT, for EventSource clients that cannot set headers" }],
      description: "Events: update {status, rider_location, eta_seconds} and done. Heartbeat comment every 15s.",
      responses: { "200": { description: "text/event-stream", content: { "text/event-stream": { schema: { type: "string" } } } }, ...errors("401", "404") } } },

    "/api/riders/{id}/location": { post: { tags: ["Riders"], summary: "Location ping (every 5s)", security: auth, parameters: [uuid("id")],
      requestBody: body({ type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" } } }),
      responses: { "204": ok("Stored"), ...errors("400", "401", "403") } } },
    "/api/riders/{id}/offers": { get: { tags: ["Riders"], summary: "Pending offers for a rider", security: auth, parameters: [uuid("id")],
      responses: { "200": ok("Offers", { type: "object", properties: { offers: { type: "array", items: { type: "object", properties: { offer_id: { type: "string" }, order_id: { type: "string" } } } } } }), ...errors("401", "403") } } },
    "/api/riders/{id}/offers/{offerId}/accept": { post: { tags: ["Riders"], summary: "Accept an offer", security: auth, parameters: [uuid("id"), uuid("offerId")],
      description: "One transaction: offer pending and unexpired, order unassigned, rider under capacity. Codes: OFFER_EXPIRED, ORDER_TAKEN, RIDER_FULL.",
      responses: { "200": ok("Assigned"), ...errors("401", "403", "409") } } },

    "/api/payments/webhook": { post: { tags: ["Payments"], summary: "Payment provider webhook",
      description: "X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + '.' + raw body)>. Forged or stale (>5 min) rejected; replays are no-ops.",
      parameters: [{ name: "X-Signature", in: "header", required: true, schema: { type: "string" } }],
      requestBody: body({ type: "object", properties: { id: { type: "string" }, type: { type: "string", example: "payment.succeeded" },
        data: { type: "object", properties: { order_id: { type: "string" }, amount: { type: "integer" } } } } }),
      responses: { "200": ok("Processed or duplicate"), ...errors("400", "401", "404") } } },

    "/api/support/ask": { post: { tags: ["Support"], summary: "Ask about an order (grounded in real data)", security: auth,
      requestBody: body({ type: "object", required: ["question"], properties: { question: { type: "string" }, order_id: { type: "string", format: "uuid" } } }),
      responses: { "200": ok("Answer, source (rules or llm) and delay classification"), ...errors("400", "401", "404") } } },
    "/api/support/delays": { get: { tags: ["Support"], summary: "Ops: delay reason breakdown of active orders (admin)", security: auth,
      responses: { "200": ok("Counts and delayed orders"), ...errors("401", "403") } } },

    "/api/eval/actors": { post: { tags: ["Test hooks"], summary: "Create riders, restaurants and customers with tokens (ENABLE_EVAL only)",
      requestBody: body({ type: "object", properties: { riders: { type: "integer" }, restaurants: { type: "integer" }, customers: { type: "integer" },
        near: { type: "object", properties: { lat: { type: "number" }, lng: { type: "number" } } }, rider_capacity: { type: "integer", default: 2 } } }),
      responses: { "201": ok("Actors with tokens"), ...errors("400") } } },
  },
};