import { createHmac } from "crypto";
import { pool } from "../src/db";

const BASE = process.env.BASE || "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const N_RIDERS = Number(process.env.RIDERS || 100);
const N_ORDERS = Number(process.env.ORDERS || 300);
const SPREAD_SEC = Number(process.env.SPREAD || 120);
const CENTER = { lat: 26.9, lng: 94.6 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: Record<string, number> = {};
const bump = (k: string) => { results[k] = (results[k] || 0) + 1; };

async function call(path: string, token?: string, body?: any, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { "Content-Type": "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  try {
    const r = await fetch(BASE + path, {
      method: body === undefined ? "GET" : "POST",
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    return { status: r.status, body: json };
  } catch {
    return { status: 0, body: null };
  }
}

const pct = (arr: number[], p: number) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

(async () => {
  const startedAt = new Date(Date.now() - 1000);
  const actors = (await call("/api/eval/actors", undefined, {
    riders: N_RIDERS, restaurants: 10, customers: 30, near: CENTER, rider_capacity: 2,
  })).body;
  if (!actors) { console.error("Could not create actors. Is ENABLE_EVAL on?"); process.exit(1); }

  let running = true;
  let created = 0, readyCount = 0, delivered = 0;
  const mine = new Set<string>();            // orders created by this run
  const readyAt = new Map<string, number>();
  const latencies: number[] = [];

  async function deliver(r: any, orderId: string) {
    await sleep(2000 + Math.random() * 3000);
    const p = await call(`/api/orders/${orderId}/status`, r.token, { status: "PICKED_UP" });
    bump(`pickup ${p.status}`);
    await sleep(2000 + Math.random() * 3000);
    const d = await call(`/api/orders/${orderId}/status`, r.token, { status: "DELIVERED" });
    bump(`deliver ${d.status}`);
    if (d.status === 200 && mine.has(orderId)) delivered++;
  }

  async function riderLoop(r: any) {
    const pos = {
      lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
      lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
    };
    let lastPing = 0;
    await sleep(Math.random() * 1000);
    while (running) {
      const now = Date.now();
      if (now - lastPing >= 5000) {
        pos.lat += (Math.random() - 0.5) * 0.0005;
        pos.lng += (Math.random() - 0.5) * 0.0005;
        const p = await call(`/api/riders/${r.id}/location`, r.token, pos);
        bump(`ping ${p.status}`);
        lastPing = now;
      }
      const offers = (await call(`/api/riders/${r.id}/offers`, r.token)).body?.offers ?? [];
      for (const o of offers) {
        const res = await call(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
        bump(`accept ${res.status}${res.body?.error?.code ? " " + res.body.error.code : ""}`);
        if (res.status === 200) {
          const t0 = readyAt.get(o.order_id);
          if (t0 && mine.has(o.order_id)) latencies.push(Date.now() - t0);
          deliver(r, o.order_id);
        }
      }
      await sleep(1000);
    }
  }

  async function orderTask(i: number) {
    await sleep((i / N_ORDERS) * SPREAD_SEC * 1000);
    const c = actors.customers[i % actors.customers.length];
    const rest = actors.restaurants[i % actors.restaurants.length];
    const o = await call("/api/orders", c.token, {
      restaurant_id: rest.id,
      items: [{ name: "Pizza", price_cents: 25000, qty: 2 }],
      drop: { lat: CENTER.lat + (Math.random() - 0.5) * 0.03, lng: CENTER.lng + (Math.random() - 0.5) * 0.03 },
    }, { "Idempotency-Key": `sim-${startedAt.getTime()}-${i}` });
    bump(`create ${o.status}`);
    if (o.status !== 201) return;
    created++;
    const id = o.body.id as string;
    mine.add(id);

    const t = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ id: `evt_${id}`, type: "payment.succeeded", data: { order_id: id, amount: 50000 } });
    const sig = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
    try {
      const w = await fetch(BASE + "/api/payments/webhook", {
        method: "POST", headers: { "X-Signature": `t=${t},v1=${sig}` }, body: raw,
      });
      bump(`webhook ${w.status}`);
    } catch { bump("webhook 0"); }

    const acc = await call(`/api/orders/${id}/status`, rest.token, { status: "ACCEPTED" });
    bump(`accepted ${acc.status}`);
    await sleep(1000 + Math.random() * 3000);
    const rd = await call(`/api/orders/${id}/status`, rest.token, { status: "READY" });
    bump(`ready ${rd.status}`);
    if (rd.status === 200) { readyAt.set(id, Date.now()); readyCount++; }
  }

  console.log(`Simulating ${N_ORDERS} orders and ${N_RIDERS} riders over ${SPREAD_SEC}s against ${BASE}`);
  const loops = actors.riders.map((r: any) => riderLoop(r));
  await Promise.all(Array.from({ length: N_ORDERS }, (_, i) => orderTask(i)));
  console.log("All orders placed. Waiting for deliveries to drain...");

  const deadline = Date.now() + 150000;
  while (Date.now() < deadline && delivered < readyCount) await sleep(2000);
  running = false;
  await sleep(1500);

  const q = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows;
  const over = await q(
    `SELECT rider_id, count(*) FROM orders
     WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP') GROUP BY rider_id HAVING count(*) > 2`);
  const dbl = await q(
    `SELECT order_id, count(*) FROM offers WHERE status = 'accepted' GROUP BY order_id HAVING count(*) > 1`);
  const stat = await q(
    `SELECT status, count(*)::int AS n FROM orders WHERE created_at >= $1 GROUP BY status ORDER BY status`, [startedAt]);

  console.log("\n=== request results ===");
  console.log(results);
  console.log("\n=== run summary ===");
  console.log({ created, ready: readyCount, delivered });
  console.log("orders by status:", Object.fromEntries(stat.map((s: any) => [s.status, s.n])));
  console.log(`assignment latency (READY to accepted): p50 ${pct(latencies, 50)}ms, p95 ${pct(latencies, 95)}ms, max ${Math.max(0, ...latencies)}ms`);
  console.log("\n=== safety checks (both must be 0) ===");
  console.log("riders over capacity:", over.length);
  console.log("orders with double acceptance:", dbl.length);

  await pool.end();
  await Promise.all(loops).catch(() => {});
  process.exit(0);
})();