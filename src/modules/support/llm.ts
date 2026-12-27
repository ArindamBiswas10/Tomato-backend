import { getOrderFacts, classifyDelay } from "./tools";

const SYSTEM =
  "You are Tomato's support assistant. Answer ONLY from tool results. " +
  "Never guess a status, time or rider detail that the tools did not return. " +
  "If the tools do not say, say you do not know. Keep the answer to 2-3 sentences.";

const tools = [
  { name: "get_order_status", description: "Status, payment, rider location, ETA and offer history of the customer's order.", input_schema: { type: "object", properties: {} } },
  { name: "get_delay_analysis", description: "Delay reason classification and explanation for the customer's order.", input_schema: { type: "object", properties: {} } },
];

export async function askLLM(question: string, orderId: string): Promise<string | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const messages: any[] = [{ role: "user", content: question }];
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-6", max_tokens: 400, system: SYSTEM, tools, messages }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const d: any = await r.json();
    if (d.stop_reason !== "tool_use")
      return d.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim() || null;
    messages.push({ role: "assistant", content: d.content });
    const results = [];
    for (const b of d.content.filter((x: any) => x.type === "tool_use")) {
      const facts = await getOrderFacts(orderId);
      const out = b.name === "get_delay_analysis" && facts ? classifyDelay(facts) : facts;
      results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out) });
    }
    messages.push({ role: "user", content: results });
  }
  return null;
}