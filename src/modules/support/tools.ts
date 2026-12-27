import { pool } from "../../db";
import { redis } from "../../redis";
import { getLocation } from "../riders/location";
import { etaSeconds } from "../tracking/routes";

export async function getOrderFacts(orderId: string) {
  const o = (await pool.query(
    `SELECT o.id, o.status, o.paid, o.total_cents, o.rider_id, o.drop_lat, o.drop_lng,
            EXTRACT(EPOCH FROM (now() - o.created_at))::int AS age_seconds,
            r.lat AS rlat, r.lng AS rlng
     FROM orders o JOIN restaurants r ON r.user_id = o.restaurant_id WHERE o.id = $1`,
    [orderId])).rows[0];
  if (!o) return null;

  const rows = (await pool.query(
    "SELECT status, count(*)::int AS n FROM offers WHERE order_id = $1 GROUP BY status", [orderId])).rows;
  const offers = { pending: 0, accepted: 0, expired: 0, ...Object.fromEntries(rows.map((x) => [x.status, x.n])) };

  let loc = null, lastSeen: number | null = null;
  if (o.rider_id) {
    loc = await getLocation(o.rider_id);
    const s = await redis.zscore("riders:seen", o.rider_id);
    lastSeen = s ? Math.round((Date.now() - Number(s)) / 1000) : null;
  }
  return {
    order_id: o.id as string, status: o.status as string, paid: o.paid as boolean,
    total_cents: o.total_cents as number, age_seconds: o.age_seconds as number,
    rider_assigned: !!o.rider_id, rider_location: loc, rider_last_seen_seconds: lastSeen,
    offers: offers as { pending: number; accepted: number; expired: number },
    eta_seconds: etaSeconds(o.status, loc, { lat: o.rlat, lng: o.rlng }, { lat: o.drop_lat, lng: o.drop_lng }),
  };
}
export type Facts = NonNullable<Awaited<ReturnType<typeof getOrderFacts>>>;

export type Reason =
  | "COMPLETED" | "CANCELLED" | "AWAITING_PAYMENT" | "RESTAURANT_DELAY" | "OFFER_PENDING"
  | "NO_RIDER_AVAILABLE" | "RIDERS_NOT_ACCEPTING" | "RIDER_OFFLINE" | "RIDER_EN_ROUTE" | "ON_TIME";

const PROBLEMS: Reason[] = ["RESTAURANT_DELAY", "NO_RIDER_AVAILABLE", "RIDERS_NOT_ACCEPTING", "RIDER_OFFLINE"];

const TEXT: Record<Reason, string> = {
  COMPLETED: "The order has been delivered.",
  CANCELLED: "The order was cancelled.",
  AWAITING_PAYMENT: "Payment has not been confirmed yet, so the restaurant cannot accept the order.",
  RESTAURANT_DELAY: "The restaurant has not moved the order forward for a while.",
  OFFER_PENDING: "The order is ready and is being offered to a nearby rider right now.",
  NO_RIDER_AVAILABLE: "The order is ready but no rider is available nearby right now.",
  RIDERS_NOT_ACCEPTING: "Several nearby riders were offered the order but did not accept in time.",
  RIDER_OFFLINE: "The assigned rider has not sent a location update recently.",
  RIDER_EN_ROUTE: "A rider is assigned and on the way.",
  ON_TIME: "The order is progressing normally.",
};

export function classifyDelay(f: Facts) {
  let reason: Reason;
  if (f.status === "DELIVERED") reason = "COMPLETED";
  else if (f.status === "CANCELLED") reason = "CANCELLED";
  else if (!f.paid) reason = "AWAITING_PAYMENT";
  else if (f.status === "PLACED" || f.status === "ACCEPTED")
    reason = f.age_seconds > 900 ? "RESTAURANT_DELAY" : "ON_TIME";
  else if (!f.rider_assigned)
    reason = f.offers.pending > 0 ? "OFFER_PENDING" : f.offers.expired >= 3 ? "RIDERS_NOT_ACCEPTING" : "NO_RIDER_AVAILABLE";
  else if (f.rider_last_seen_seconds === null || f.rider_last_seen_seconds > 60) reason = "RIDER_OFFLINE";
  else reason = "RIDER_EN_ROUTE";
  return { reason, delayed: PROBLEMS.includes(reason), explanation: TEXT[reason] };
}

export function ruleAnswer(question: string, f: Facts, a: ReturnType<typeof classifyDelay>) {
  const mins = f.eta_seconds ? Math.max(1, Math.round(f.eta_seconds / 60)) : null;
  const where = `Your order is currently ${f.status}.` +
    (f.rider_location ? ` The rider is assigned and last seen at (${f.rider_location.lat.toFixed(4)}, ${f.rider_location.lng.toFixed(4)}).` : "") +
    (mins ? ` Estimated arrival in about ${mins} minutes.` : "");
  if (/late|delay|why|der|kyun|slow/i.test(question)) return `${a.explanation} ${where}`;
  return where;
}