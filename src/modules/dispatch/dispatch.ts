import { pool } from "../../db";
import { nearestOnline } from "../riders/location";

const RADIUS_KM = 5;

export async function runDispatch(orderId: string) {
  const o = (await pool.query(
    `SELECT o.id, o.status, o.rider_id, r.lat, r.lng
     FROM orders o JOIN restaurants r ON r.user_id = o.restaurant_id WHERE o.id = $1`, [orderId])).rows[0];
  if (!o || o.status !== "READY" || o.rider_id) return;

  const live = await pool.query(
    "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'pending' AND expires_at > now()", [orderId]);
  if (live.rowCount) return;                       // offer abhi chal rahi hai

  const near = await nearestOnline(o.lat, o.lng, RADIUS_KM, 20);   // nazdeek pehle
  if (!near.length) return;                        // sweeper baad mein dobara try karega

  const free = await pool.query(
    `SELECT r.user_id FROM riders r
     WHERE r.user_id = ANY($1::uuid[])
       AND r.active_orders + (SELECT count(*) FROM offers f WHERE f.rider_id = r.user_id
             AND f.status = 'pending' AND f.expires_at > now()) < r.capacity
       AND NOT EXISTS (SELECT 1 FROM offers x WHERE x.order_id = $2 AND x.rider_id = r.user_id)`,
    [near.map((n) => n.id), orderId]);
  const ok = new Set(free.rows.map((r) => r.user_id));

  for (const c of near) {
    if (!ok.has(c.id)) continue;
    try {
      await pool.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, now() + interval '30 seconds')`, [orderId, c.id]);
      return;                                      // offer chali gayi
    } catch (e: any) {
      if (e.code === "23505") {
        if (e.constraint === "one_pending_offer_per_order") return;  // kisi aur worker ne pehle de di
        continue;                                  // is rider ko pehle de chuke the
      }
      throw e;
    }
  }
}