import { Worker } from "bullmq";
import IORedis from "ioredis";
import { config } from "./config";
import { pool } from "./db";
import { kick } from "./modules/dispatch/queue";
import { runDispatch } from "./modules/dispatch/dispatch";
import { sweepOffline } from "./modules/riders/location";

new Worker("dispatch", async (job) => runDispatch(job.data.orderId), {
  connection: new IORedis(config.redisUrl, { maxRetriesPerRequest: null }),
  concurrency: 10,
});

setInterval(async () => {
  try {
    await pool.query("UPDATE offers SET status='expired' WHERE status='pending' AND expires_at <= now()");
    const r = await pool.query(
      `SELECT o.id FROM orders o
       WHERE o.status = 'READY' AND o.rider_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'pending')
       ORDER BY o.created_at LIMIT 200`);
    await Promise.all(r.rows.map((x) => kick(x.id)));
    await sweepOffline();
  } catch (e) { console.error("sweeper", e); }
}, 2000);

console.log("dispatch worker running");