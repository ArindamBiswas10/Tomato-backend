import { Router } from "express";
import { randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { tx } from "../../db";
import { ah } from "../../common/async";
import { signToken, Role } from "../../common/auth";

export const evalRoutes = Router();

const count = z.number().int().min(0).max(1000).default(0);
const body = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

const dummyHash = bcrypt.hashSync(randomUUID(), 4);   // ek baar banta hai, sab ke kaam aata hai

// ~±2 km ke andar random point
function scatter(lat: number, lng: number) {
  const d = 0.018;   // ~2 km in degrees of latitude
  return {
    lat: lat + (Math.random() - 0.5) * 2 * d,
    lng: lng + ((Math.random() - 0.5) * 2 * d) / Math.cos((lat * Math.PI) / 180),
  };
}

evalRoutes.post("/actors", ah(async (req, res) => {
  const b = body.parse(req.body);

  const out = await tx(async (c) => {
    const mkUser = async (role: Role) => {
      const r = await c.query(
        `INSERT INTO users (email, password_hash, role)
         VALUES ($1, $2, $3) RETURNING id`,
        [`${role}-${randomUUID()}@eval.test`, dummyHash, role]
      );
      const id = r.rows[0].id as string;
      return { id, token: signToken({ id, role }) };
    };

    const riders = [];
    for (let i = 0; i < b.riders; i++) {
      const u = await mkUser("rider");
      await c.query(
        "INSERT INTO riders (user_id, capacity) VALUES ($1, $2)",
        [u.id, b.rider_capacity]
      );
      riders.push({ ...u, capacity: b.rider_capacity });
    }

    const restaurants = [];
    for (let i = 0; i < b.restaurants; i++) {
      const u = await mkUser("restaurant");
      const p = scatter(b.near.lat, b.near.lng);
      await c.query(
        "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4)",
        [u.id, `Restaurant ${i + 1}`, p.lat, p.lng]
      );
      restaurants.push(u);
    }

    const customers = [];
    for (let i = 0; i < b.customers; i++) customers.push(await mkUser("customer"));

    return { riders, restaurants, customers };
  });

  res.status(201).json(out);
}));