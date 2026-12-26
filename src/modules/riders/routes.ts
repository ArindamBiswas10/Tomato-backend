import { Router } from "express";
import { z } from "zod";
import { ah } from "../../common/async";
import { requireAuth, requireRole } from "../../common/auth";
import { forbidden } from "../../common/errors";
import { recordPing } from "./location";

export const riderRoutes = Router();
riderRoutes.use(requireAuth);

const ping = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

riderRoutes.post("/:id/location", requireRole("rider", "admin"), ah(async (req, res) => {
  if (req.user!.role === "rider" && req.user!.id !== req.params.id)
    throw forbidden("You can only update your own location");
  const { lat, lng } = ping.parse(req.body);
  await recordPing(req.params.id as string, lat, lng);
  res.status(204).end();
}));