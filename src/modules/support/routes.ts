import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db";
import { ah } from "../../common/async";
import { requireAuth, requireRole } from "../../common/auth";
import { badRequest, notFound } from "../../common/errors";
import { getOrderFacts, classifyDelay, ruleAnswer } from "./tools";
import { askLLM } from "./llm";

export const supportRoutes = Router();
supportRoutes.use(requireAuth);

const body = z.object({ question: z.string().min(3).max(500), order_id: z.string().uuid().optional() });

supportRoutes.post("/ask", requireRole("customer", "admin"), ah(async (req, res) => {
  const { question, order_id } = body.parse(req.body);
  const u = req.user!;
  let id = order_id;
  if (!id) {
    if (u.role !== "customer") throw badRequest("order_id is required");
    id = (await pool.query(
      "SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1", [u.id])).rows[0]?.id;
    if (!id) throw notFound("You have no orders");
  }
  const own = (await pool.query("SELECT customer_id FROM orders WHERE id = $1", [id])).rows[0];
  if (!own || (u.role === "customer" && own.customer_id !== u.id)) throw notFound("Order not found");

  const facts = await getOrderFacts(id!);
  if (!facts) throw notFound("Order not found");
  const analysis = classifyDelay(facts);

  let answer: string | null = null, source = "rules";
  try { answer = await askLLM(question, id!); if (answer) source = "llm"; } catch { /* rules par fallback */ }
  if (!answer) answer = ruleAnswer(question, facts, analysis);

  res.json({ answer, source, order_id: id, status: facts.status, delay: analysis });
}));

// ops: active orders ka delay-reason breakdown
supportRoutes.get("/delays", requireRole("admin"), ah(async (_req, res) => {
  const ids = (await pool.query(
    `SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 100`)).rows;
  const counts: Record<string, number> = {};
  const orders = [];
  for (const { id } of ids) {
    const f = await getOrderFacts(id);
    if (!f) continue;
    const a = classifyDelay(f);
    counts[a.reason] = (counts[a.reason] || 0) + 1;
    if (a.delayed) orders.push({ order_id: id, status: f.status, reason: a.reason, age_seconds: f.age_seconds });
  }
  res.json({ counts, delayed_orders: orders });
}));