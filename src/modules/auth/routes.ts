import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool } from "../../db";
import { ah } from "../../common/async";
import { signToken, requireAuth } from "../../common/auth";
import { conflict, unauthorized } from "../../common/errors";

export const authRoutes = Router();

const creds = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

authRoutes.post("/signup", ah(async (req, res) => {
  const { email, password } = creds.parse(req.body);
  const hash = await bcrypt.hash(password, 10);
  try {
    const r = await pool.query(
      `INSERT INTO users (email, password_hash, role)
       VALUES ($1, $2, 'customer') RETURNING id, role`,
      [email.toLowerCase(), hash]
    );
    const user = r.rows[0];
    res.status(201).json({ token: signToken(user), user });
  } catch (e: any) {
    if (e.code === "23505") throw conflict("EMAIL_TAKEN", "Email already registered");
    throw e;
  }
}));

authRoutes.post("/login", ah(async (req, res) => {
  const { email, password } = creds.parse(req.body);
  const r = await pool.query(
    "SELECT id, role, password_hash FROM users WHERE email = $1",
    [email.toLowerCase()]
  );
  const u = r.rows[0];
  // same message for "no user" and "wrong password": don't reveal which emails exist
  if (!u || !(await bcrypt.compare(password, u.password_hash)))
    throw unauthorized("Invalid email or password");
  res.json({ token: signToken({ id: u.id, role: u.role }), user: { id: u.id, role: u.role } });
}));

authRoutes.get("/me", requireAuth, (req, res) => res.json({ user: req.user }));