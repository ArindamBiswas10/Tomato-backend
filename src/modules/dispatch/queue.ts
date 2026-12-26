import { Queue } from "bullmq";
import IORedis from "ioredis";
import { config } from "../../config";

const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
export const dispatchQueue = new Queue("dispatch", {
  connection,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100 },
});

// ek 1.5s window mein ek order ke duplicate jobs nahi banenge
export const kick = (orderId: string) =>
  dispatchQueue.add("dispatch", { orderId }, { jobId: `${orderId}-${Math.floor(Date.now() / 1500)}` });