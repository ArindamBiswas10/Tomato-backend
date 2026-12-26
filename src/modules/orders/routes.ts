import { Router } from "express";
import { z } from "zod";
import { pool, tx } from "../../db";
import { ah } from "../../common/async";
import { requireAuth, requireRole } from "../../common/auth";
import { badRequest, conflict, forbidden, notFound } from "../../common/errors";
import { checkTransition, Status } from "./state";
import { kick } from "../dispatch/queue";

export const orderRoutes = Router();
orderRoutes.use(requireAuth);

const view = (o: any) => ({
  id: o.id, status: o.status, total: o.total_cents, paid: o.paid,
  restaurant_id: o.restaurant_id, customer_id: o.customer_id, rider_id: o.rider_id,
});

const createBody = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    name: z.string().min(1),
    price_cents: z.number().int().positive(),
    qty: z.number().int().positive().max(50),
  })).min(1),
  drop: z.object({ lat: z.number(), lng: z.number() }),
});

// ---------- CREATE (idempotent) ----------
orderRoutes.post("/", requireRole("customer"), ah(async (req, res) => {
  const key = req.header("Idempotency-Key");
  if (!key) throw badRequest("Idempotency-Key header is required");
  const b = createBody.parse(req.body);
  const userId = req.user!.id;
  const total = b.items.reduce((s, i) => s + i.price_cents * i.qty, 0);   // server nikalta hai, client ka total nahi

  const { order, created } = await tx(async (c) => {
    const claim = await c.query(
      `INSERT INTO idempotency_keys (user_id, key) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING key`, [userId, key]);

    if (claim.rowCount === 0) {      // key pehle aa chuki hai: purana order wapas do
      const r = await c.query(
        `SELECT o.* FROM idempotency_keys k JOIN orders o ON o.id = k.order_id
         WHERE k.user_id = $1 AND k.key = $2`, [userId, key]);
      return { order: r.rows[0], created: false };
    }

    try {
      const r = await c.query(
        `INSERT INTO orders (customer_id, restaurant_id, total_cents, drop_lat, drop_lng)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [userId, b.restaurant_id, total, b.drop.lat, b.drop.lng]);
      await c.query(
        "UPDATE idempotency_keys SET order_id = $3 WHERE user_id = $1 AND key = $2",
        [userId, key, r.rows[0].id]);
      return { order: r.rows[0], created: true };
    } catch (e: any) {
      if (e.code === "23503") throw notFound("Restaurant not found");   // foreign key fail
      throw e;
    }
  });

  res.status(created ? 201 : 200).json(view(order));
}));

// ---------- GET ----------
orderRoutes.get("/:id", ah(async (req, res) => {
  const r = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const o = r.rows[0];
  const u = req.user!;
  const mine = o && (u.role === "admin" || [o.customer_id, o.restaurant_id, o.rider_id].includes(u.id));
  if (!mine) throw notFound("Order not found");   // doosre ka order hai to bhi 404, existence mat batao
  res.json(view(o));
}));

// ---------- STATUS ----------
orderRoutes.post("/:id/status", ah(async (req, res) => {
  const { status: to } = z.object({
    status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  }).parse(req.body);
  const u = req.user!;

  const updated = await tx(async (c) => {
    const cur = (await c.query("SELECT * FROM orders WHERE id = $1", [req.params.id])).rows[0];
    if (!cur) throw notFound("Order not found");

    // 1. ye order tumhara hai?
    const owns =
      u.role === "admin" ||
      (u.role === "customer" && cur.customer_id === u.id) ||
      (u.role === "restaurant" && cur.restaurant_id === u.id) ||
      (u.role === "rider" && cur.rider_id === u.id);
    if (!owns) throw notFound("Order not found");

    // 2. move legal hai, aur tum kar sakte ho?
    const verdict = checkTransition(cur.status as Status, to, u.role);
    if (verdict === "illegal") throw conflict("ILLEGAL_TRANSITION", `${cur.status} -> ${to} is not allowed`);
    if (verdict === "forbidden") throw forbidden(`${u.role} cannot move ${cur.status} -> ${to}`);

    // 3. extra shart: payment ke bina accept nahi
    if (to === "ACCEPTED" && !cur.paid) throw conflict("PAYMENT_REQUIRED", "Order is not paid yet");

    // 4. asli kaam: check + write ek hi statement mein
    const r = await c.query(
      `UPDATE orders SET status = $1
       WHERE id = $2 AND status = $3 ${to === "ACCEPTED" ? "AND paid = true" : ""}
       RETURNING *`,
      [to, cur.id, cur.status]);
    if (r.rowCount === 0) throw conflict("STATE_CHANGED", "Order changed, please retry");
    const o = r.rows[0];

    // 5. cancel hua aur rider assign tha: uski jagah wapas khaali karo
    if (to === "CANCELLED") {
      if (o.rider_id)
        await c.query("UPDATE riders SET active_orders = active_orders - 1 WHERE user_id = $1", [o.rider_id]);
      await c.query("UPDATE offers SET status = 'expired' WHERE order_id = $1 AND status = 'pending'", [o.id]);
    }
    if (to === "DELIVERED" && o.rider_id)
      await c.query("UPDATE riders SET active_orders = active_orders - 1 WHERE user_id = $1", [o.rider_id]);

    return o;
  });

  

  // TODO Phase 5: if (to === "READY") dispatch queue mein daalo (commit ke BAAD)
  if (to === "READY") await kick(updated.id);
  
  res.json(view(updated));
}));