import { CITY_CENTRES } from "./auth.js";

/** Current weather from Open-Meteo (free, no key). Only the city centre is sent, never a user's address. */
export type Weather = { temperature: number; kind: "rainy" | "hot" | "cold" | "pleasant"; idea: string };
const IDEAS = {
  rainy: "A hot snack for this rain", hot: "Something light for this heat",
  cold: "Something warm for this cold", pleasant: "Street food for this weather",
};
const CACHE_MS = 30 * 60_000;
const cache = new Map<string, { at: number; value: Promise<Weather | null> }>();

export function describeWeather(temperature: number, code: number): Weather {
  const rainy = (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95; // WMO codes: drizzle, rain, showers, thunder
  const kind = rainy ? "rainy" : temperature >= 32 ? "hot" : temperature <= 18 ? "cold" : "pleasant";
  return { temperature: Math.round(temperature), kind, idea: IDEAS[kind] };
}

async function load(city: string): Promise<Weather | null> {
  const [lat, lng] = CITY_CENTRES[city];
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code`, { signal: AbortSignal.timeout(2000) });
    const { current } = await r.json() as any;
    return typeof current?.temperature_2m === "number" ? describeWeather(current.temperature_2m, current.weather_code) : null;
  } catch { return null; }
}

/** Returns null when the weather is unavailable: ordering must never depend on it. */
export function weatherFor(city: string): Promise<Weather | null> {
  if (process.env.WEATHER === "off" || !CITY_CENTRES[city]) return Promise.resolve(null);
  const hit = cache.get(city);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = load(city);
  cache.set(city, { at: Date.now(), value });
  void value.then((w) => { if (!w) cache.delete(city); });
  return value;
}
