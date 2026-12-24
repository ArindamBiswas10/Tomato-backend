import express from "express";
import cors from "cors";
import { pool } from "./db";
import { errorHandler, notFound } from "./common/errors";

export const app = express();

app.use(cors());
app.use(express.json());

app.get("/health", async (_req, res) => {
  await pool.query("SELECT 1");   // DB sach mein jawab de raha hai ya nahi
  res.status(200).json({
    success: true,
    message: "Tomato Backend is running!",
  });
});

app.use((_req, _res, next) => next(notFound("Route not found")));
app.use(errorHandler);   // hamesha sabse aakhir mein