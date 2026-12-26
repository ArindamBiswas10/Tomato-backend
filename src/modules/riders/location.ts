import { redis } from "../../redis";

const GEO = "riders:geo";
const SEEN = "riders:seen";
export const OFFLINE_AFTER_MS = 60_000;

export async function recordPing(riderId: string, lat: number, lng: number) {
  await redis.pipeline()
    .geoadd(GEO, lng, lat, riderId)          
    .zadd(SEEN, Date.now(), riderId)
    .exec();
}

// radius (km) ke andar online riders, nazdeek wala pehle
export async function nearestOnline(lat: number, lng: number, radiusKm: number, limit = 20) {
  const found = (await redis.geosearch(
    GEO, "FROMLONLAT", lng, lat, "BYRADIUS", radiusKm, "km", "ASC", "COUNT", limit * 3, "WITHDIST"
  )) as [string, string][];
  if (!found.length) return [];

  const seen = await redis.zmscore(SEEN, ...found.map((f) => f[0]));
  const cutoff = Date.now() - OFFLINE_AFTER_MS;
  return found
    .map(([id, dist], i) => ({ id, km: Number(dist), seen: seen[i] ? Number(seen[i]) : 0 }))
    .filter((r) => r.seen >= cutoff)         // 60s se purane = offline
    .slice(0, limit);
}

export async function getLocation(riderId: string) {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

// purane riders hatao 
export async function sweepOffline() {
  const stale = await redis.zrangebyscore(SEEN, "-inf", Date.now() - OFFLINE_AFTER_MS);
  if (stale.length) await redis.pipeline().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
  return stale.length;
}