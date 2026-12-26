import { createHmac } from "crypto";
const BASE = "http://localhost:3000";
const SECRET = "whsec_aiopen_r2_test";
const N_ORDERS = 10, N_RIDERS = 4;

const j = async (path: string, token?: string, body?: any, headers: Record<string, string> = {}) => {
  const h: Record<string, string> = { "Content-Type": "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;

  const r = await fetch(BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};

(async () => {
  const a = (await j("/api/eval/actors", undefined, {
    riders: N_RIDERS, restaurants: 1, customers: 1, near: { lat: 26.9, lng: 94.6 }, rider_capacity: 2,
  })).body;
  const cust = a.customers[0].token, rest = a.restaurants[0];
  for (const r of a.riders) await j(`/api/riders/${r.id}/location`, r.token, { lat: 26.9, lng: 94.6 });

  const ids: string[] = await Promise.all(Array.from({ length: N_ORDERS }, async (_, i) => {
    const o = (await j("/api/orders", cust, {
      restaurant_id: rest.id, items: [{ name: "Pizza", price_cents: 25000, qty: 2 }], drop: { lat: 26.91, lng: 94.61 },
    }, { "Idempotency-Key": `race-${Date.now()}-${i}` })).body;
    const t = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ id: `evt_${o.id}`, type: "payment.succeeded", data: { order_id: o.id, amount: 50000 } });
    const sig = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
    await fetch(BASE + "/api/payments/webhook", { method: "POST", headers: { "X-Signature": `t=${t},v1=${sig}` }, body: raw });
    await j(`/api/orders/${o.id}/status`, rest.token, { status: "ACCEPTED" });
    return o.id;
  }));

  await Promise.all(ids.map((id) => j(`/api/orders/${id}/status`, rest.token, { status: "READY" })));

  const results: Record<string, number> = {};
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    await Promise.all(a.riders.map(async (r: any) => {
      const offers = (await j(`/api/riders/${r.id}/offers`, r.token)).body.offers;
      for (const o of offers) {
        const res = await j(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
        const k = String(res.status) + (res.body?.error?.code ? ` ${res.body.error.code}` : "");
        results[k] = (results[k] || 0) + 1;
      }
    }));
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log("accept results:", results);
})();