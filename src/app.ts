import express from "express";
import cors from "cors";
import { pool } from "./db";
import { errorHandler, notFound } from "./common/errors";
import swaggerUi from "swagger-ui-express";
import { openapi } from "./docs/openapi";
import { authRoutes } from "./modules/auth/routes";
import { config } from "./config";
import { evalRoutes } from "./modules/eval/routes";
import { trackRoutes } from "./modules/tracking/routes";
import { orderRoutes } from "./modules/orders/routes";
import { paymentRoutes } from "./modules/payments/routes";
import { riderRoutes } from "./modules/riders/routes";
import { supportRoutes } from "./modules/support/routes";
import { rateLimit } from "./common/rateLimit";

export const app = express();
app.set("trust proxy", 1);

app.use(cors());
app.use("/api/payments", express.raw({ type: "*/*" }), paymentRoutes);
app.use(express.json());
app.use(rateLimit);

app.get("/openapi.json", (_req, res) => res.json(openapi));
app.use("/docs", swaggerUi.serve, swaggerUi.setup(openapi as any));


app.get("/health", async (_req, res) => {
  await pool.query("SELECT 1");   // DB sach mein jawab de raha hai ya nahi
  res.status(200).json({
    success: true,
    message: "Tomato Backend is running!",
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/orders", trackRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/riders", riderRoutes);
app.use("/api/support", supportRoutes);

if (config.enableEval) app.use("/api/eval", evalRoutes);

app.use((_req, _res, next) => next(notFound("Route not found")));

app.use(errorHandler);   