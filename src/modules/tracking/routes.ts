import { Router } from "express";
import { pool } from "../../db";
import { requireAuth } from "../../common/auth";
import { notFound } from "../../common/errors";
import { getLocation } from "../riders/location";

export const trackRoutes = Router();

const SPEED_KMH = 20;
type P = { lat: number; lng: number };

export function km(a: P, b: P) {
  const R = 6371, rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function etaSeconds(status: string, rider: P | null, rest: P, drop: P): number | null {
  if (!rider) return null;
  let d: number;
  if (status === "PICKED_UP") d = km(rider, drop);
  else if (status === "READY" || status === "ACCEPTED") d = km(rider, rest) + km(rest, drop);
  else return null;
  return Math.round((d / SPEED_KMH) * 3600);
}

trackRoutes.get(
  "/:id/track",
  (req, _res, next) => {           // EventSource header nahi bhej sakta: ?token= bhi chalega
    if (!req.headers.authorization && typeof req.query.token === "string")
      req.headers.authorization = `Bearer ${req.query.token}`;
    next();
  },
  requireAuth,
  async (req, res, next) => {
    try {
      const load = async () => (await pool.query(
        `SELECT o.*, r.lat AS rlat, r.lng AS rlng FROM orders o
         JOIN restaurants r ON r.user_id = o.restaurant_id WHERE o.id = $1`,
        [req.params.id])).rows[0];

      const first = await load();
      const u = req.user!;
      const mine = first && (u.role === "admin" ||
        [first.customer_id, first.restaurant_id, first.rider_id].includes(u.id));
      if (!mine) return next(notFound("Order not found"));

      res.set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();

      const send = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      let last = "";
      let closed = false;
      const tick = async () => {
        if (closed) return;
        const o = await load();
        const loc = o.rider_id ? await getLocation(o.rider_id) : null;
        const snap = {
          order_id: o.id,
          status: o.status,
          rider_id: o.rider_id,
          rider_location: loc,
          eta_seconds: etaSeconds(o.status, loc, { lat: o.rlat, lng: o.rlng },
                                  { lat: o.drop_lat, lng: o.drop_lng }),
        };
        const key = JSON.stringify(snap);
        if (key !== last) { last = key; send("update", snap); }
        if (o.status === "DELIVERED" || o.status === "CANCELLED") {
          send("done", { status: o.status });
          cleanup(); res.end();
        }
      };

      const poll = setInterval(() => tick().catch(() => {}), 1000);
      const beat = setInterval(() => res.write(": ping\n\n"), 15000);
      const cleanup = () => { closed = true; clearInterval(poll); clearInterval(beat); };
      req.on("close", cleanup);

      await tick();
    } catch (e) { next(e); }
  }
);

