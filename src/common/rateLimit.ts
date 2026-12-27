import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { redis } from "../redis";
import { config } from "../config";
import { AppError } from "./errors";

const WINDOW_SEC = 60;
const USER_LIMIT = 600;   
const AUTH_LIMIT = 30;    

const EXEMPT = [
  /^\/health/, /^\/docs/, /^\/openapi\.json/,
  /^\/api\/payments\//, /^\/api\/eval\//,
  /^\/api\/riders\/[^/]+\/location$/,
  /^\/api\/orders\/[^/]+\/track$/,
];

function userKey(req: Request): string {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) {
    try {
      const p = jwt.verify(h.slice(7), config.jwtSecret) as jwt.JwtPayload;
      if (p.sub) return `rl:u:${p.sub}`;
    } catch { /* bina valid token ke IP se gino */ }
  }
  return `rl:ip:${req.ip}`;
}

export async function rateLimit(req: Request, res: Response, next: NextFunction) {
  if (EXEMPT.some((r) => r.test(req.path))) return next();

  const isAuth = req.path === "/api/auth/login" || req.path === "/api/auth/signup";
  const key = isAuth ? `rl:auth:${req.ip}` : userKey(req);
  const limit = isAuth ? AUTH_LIMIT : USER_LIMIT;

  try {
    const r = await redis.multi().incr(key).ttl(key).exec();
    const count = Number(r?.[0]?.[1]);
    let ttl = Number(r?.[1]?.[1]);
    if (ttl < 0) { await redis.expire(key, WINDOW_SEC); ttl = WINDOW_SEC; }

    res.set("X-RateLimit-Limit", String(limit));
    res.set("X-RateLimit-Remaining", String(Math.max(0, limit - count)));
    if (count > limit) {
      res.set("Retry-After", String(ttl));
      return next(new AppError(429, "RATE_LIMITED", "Too many requests, slow down"));
    }
  } catch {
    /* Redis down: fail open */
  }
  next();
}