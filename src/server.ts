import { app } from "./app";
import { config } from "./config";
import { sweepOffline } from "./modules/riders/location";
setInterval(() => sweepOffline().catch(console.error), 15_000).unref();

app.listen(config.port, () => {
  console.log(`Tomato server running on port ${config.port}`);
});