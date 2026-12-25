import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config";
import { unauthorized, forbidden } from "./errors";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export interface AuthUser { id: string; role: Role }

declare global {
  namespace Express {
    interface Request { user?: AuthUser }
  }
}

export const signToken = (u: AuthUser) =>
  jwt.sign({ role: u.role }, config.jwtSecret, { subject: u.id, expiresIn: "7d" });

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return next(unauthorized("Missing token"));
  try {
    const p = jwt.verify(h.slice(7), config.jwtSecret) as jwt.JwtPayload;
    req.user = { id: p.sub as string, role: p.role as Role };
    next();
  } catch {
    next(unauthorized("Invalid or expired token"));
  }
}

export const requireRole =
  (...roles: Role[]) =>
  (req: Request, _res: Response, next: NextFunction) =>
    req.user && roles.includes(req.user.role) ? next() : next(forbidden());