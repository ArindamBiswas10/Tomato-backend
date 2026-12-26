import { Router } from "express";
import { createHmac, timingSafeEqual } from "crypto";
import { z } from "zod";
import { tx } from "../../db";
import { config } from "../../config";
import { ah } from "../../common/async";
import { AppError, badRequest, notFound } from "../../common/errors";

export const paymentRoutes = Router();

const TOLERANCE_SEC = 300;

function verify(raw: Buffer, header: string | undefined) {
  if (!header) throw new AppError(401, "INVALID_SIGNATURE", "Missing signature");
  const parts = Object.fromEntries(
    header.split(",").map((p) => p.trim().split("=") as [string, string])
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!t || !v1) throw new AppError(401, "INVALID_SIGNATURE", "Malformed signature");

  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_SEC)
    throw new AppError(401, "STALE_SIGNATURE", "Timestamp outside tolerance");

  const expected = createHmac("sha256", config.webhookSecret)
    .update(`${t}.`).update(raw).digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(v1);
  if (a.length !== b.length || !timingSafeEqual(a, b))
    throw new AppError(401, "INVALID_SIGNATURE", "Signature mismatch");
}

const event = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.number().int() }),
});

paymentRoutes.post("/webhook", ah(async (req, res) => {
  const raw = req.body as Buffer;
  verify(raw, req.header("X-Signature"));

  let json: unknown;
  try { json = JSON.parse(raw.toString("utf8")); } catch { throw badRequest("Invalid JSON"); }
  const ev = event.parse(json);

  if (ev.type !== "payment.succeeded") return res.json({ received: true, ignored: true });

  const result = await tx(async (c) => {
    const claim = await c.query(
      "INSERT INTO payment_events (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id", [ev.id]);
    if (claim.rowCount === 0) return { duplicate: true };

    const o = (await c.query(
      "SELECT id, total_cents FROM orders WHERE id = $1 FOR UPDATE", [ev.data.order_id])).rows[0];
    if (!o) throw notFound("Order not found");
    if (o.total_cents !== ev.data.amount) throw badRequest("Amount does not match order total");

    await c.query("UPDATE orders SET paid = true WHERE id = $1 AND status <> 'CANCELLED'", [o.id]);
    return { duplicate: false };
  });

  res.json({ received: true, duplicate: result.duplicate });
}));