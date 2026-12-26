import { Router } from "express";
import { z } from "zod";
import { ah } from "../../common/async";
import { requireAuth, requireRole } from "../../common/auth";
import { forbidden } from "../../common/errors";
import { recordPing } from "./location";
import { tx,pool } from "../../db";
import { AppError,conflict } from "../../common/errors";
import { kick } from "../dispatch/queue";

export const riderRoutes = Router();
riderRoutes.use(requireAuth);

const ping = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

riderRoutes.post("/:id/location", requireRole("rider", "admin"), ah(async (req, res) => {
  if (req.user!.role === "rider" && req.user!.id !== req.params.id)
    throw forbidden("You can only update your own location");
  const { lat, lng } = ping.parse(req.body);
  await recordPing(req.params.id as string, lat, lng);
  res.status(204).end();
}));

riderRoutes.get("/:id/offers", requireRole("rider", "admin"), ah(async (req, res) => {
  if (req.user!.role === "rider" && req.user!.id !== req.params.id) throw forbidden();
  const r = await pool.query(
    `SELECT id AS offer_id, order_id FROM offers
     WHERE rider_id = $1 AND status = 'pending' AND expires_at > now()`, [req.params.id]);
  res.json({ offers: r.rows });
}));

riderRoutes.post("/:id/offers/:offerId/accept", requireRole("rider"), ah(async (req, res) => {
  const riderId = req.params.id as string;
  const offerId = req.params.offerId as string;
  if (req.user!.id !== riderId) throw forbidden("Not your offer");

  try {
    const out = await tx(async (c) => {
      // 1. offer ab bhi pending aur unexpired hai? (late accept yahin girta hai)
      const offer = (await c.query(
        `UPDATE offers SET status = 'accepted'
         WHERE id = $1 AND rider_id = $2 AND status = 'pending' AND expires_at > now()
         RETURNING order_id`, [offerId, riderId])).rows[0];
      if (!offer) throw conflict("OFFER_EXPIRED", "Offer expired or no longer available");

      // 2. order abhi bhi READY aur unassigned hai?
      const ord = await c.query(
        "UPDATE orders SET rider_id = $1 WHERE id = $2 AND rider_id IS NULL AND status = 'READY'",
        [riderId, offer.order_id]);
      if (!ord.rowCount) throw conflict("ORDER_TAKEN", "Order is no longer available");

      // 3. rider ke paas jagah hai?
      const rid = await c.query(
        "UPDATE riders SET active_orders = active_orders + 1 WHERE user_id = $1 AND active_orders < capacity",
        [riderId]);
      if (!rid.rowCount) throw conflict("RIDER_FULL", "Rider is at capacity");

      return { offer_id: offerId, order_id: offer.order_id, rider_id: riderId };
    });
    res.json(out);
  } catch (e: any) {
    if (e?.code === "ORDER_TAKEN" || e?.code === "RIDER_FULL") {
      // rollback ho chuka; offer ko expire karo aur order ko turant agle rider ke liye bhejo
      const r = await pool.query(
        "UPDATE offers SET status='expired' WHERE id=$1 AND status='pending' RETURNING order_id", [offerId]);
      if (r.rows[0]) await kick(r.rows[0].order_id);
    }
    throw e;
  }
}));