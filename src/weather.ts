import { distanceMeters } from './picker';
import type { LatLon } from './storage';

const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const TIMEOUT_MS = 5_000;
const CACHE_MS = 15 * 60_000;
/** Ett väderanrop gäller för sökplatser inom så här många meter. */
const CACHE_DISTANCE_M = 1_000;
const WIND_LIMIT_MS = 10; // m/s
const COLD_LIMIT_C = -10;

interface Current {
  weather_code: number;
  wind_speed_10m: number;
  temperature_2m: number;
}

/** Senaste väderanropet, bara i minnet. */
let cached: { at: number; location: LatLon; reason: string | null } | null = null;

/**
 * Varför vädret är dåligt ("❄️ Snöar" osv.), eller null om det är okej.
 * Fallerar anropet blir svaret null, så att appen slumpar som vanligt utan fel.
 */
export async function badWeatherReason(location: LatLon): Promise<string | null> {
  if (
    cached &&
    Date.now() - cached.at < CACHE_MS &&
    distanceMeters(cached.location.lat, cached.location.lon, location.lat, location.lon) <=
      CACHE_DISTANCE_M
  ) {
    return cached.reason;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const url =
      `${ENDPOINT}?latitude=${location.lat.toFixed(4)}&longitude=${location.lon.toFixed(4)}` +
      '&current=weather_code,wind_speed_10m,temperature_2m&wind_speed_unit=ms';
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const { current } = (await res.json()) as { current?: Current };
    if (!current) return null;
    const reason = classify(current);
    cached = { at: Date.now(), location, reason };
    return reason;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Regn, snö, skurar och åska räknas som dåligt väder – inte duggregn (51–57). */
function classify({ weather_code: code, wind_speed_10m: wind, temperature_2m: temp }: Current): string | null {
  const between = (lo: number, hi: number) => code >= lo && code <= hi;
  if (between(95, 99)) return '⛈️ Åska';
  if (between(71, 77) || between(85, 86)) return '❄️ Snöar';
  if (between(61, 67) || between(80, 82)) return '🌧️ Regnar';
  if (wind > WIND_LIMIT_MS) return '💨 Blåsigt';
  if (temp < COLD_LIMIT_C) return '🥶 Kallt';
  return null;
}
