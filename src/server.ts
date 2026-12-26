import { app } from "./app";
import { config } from "./config";
import { sweepOffline } from "./modules/riders/location";


app.listen(config.port, () => {
  console.log(`Tomato server running on port ${config.port}`);
});