import "dotenv/config";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: need("DATABASE_URL"),
  redisUrl: need("REDIS_URL"),
  jwtSecret: need("JWT_SECRET"),
  webhookSecret: need("WEBHOOK_SECRET"),
  enableEval: process.env.ENABLE_EVAL === "true",
};