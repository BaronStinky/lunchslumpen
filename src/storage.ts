export interface Restaurant {
  id: string; // Google place id
  name: string;
  lat: number;
  lon: number;
  cuisine?: string;
  website?: string;
  primaryType?: string; // Google-typ, t.ex. "pizza_restaurant"
  types?: string[];
  periods?: OpeningPeriod[]; // regularOpeningHours.periods; saknas = okända öppettider
  servesLunch?: boolean;
}

/** En öppetperiod från Google Places. day: 0 = söndag. Saknas close är det öppet dygnet runt. */
export interface OpeningPeriod {
  open: { day: number; hour?: number; minute?: number };
  close?: { day: number; hour?: number; minute?: number };
}

export type CuisineGroup =
  | 'pizza'
  | 'burger'
  | 'asian'
  | 'indian'
  | 'middleEastern'
  | 'italian'
  | 'mexican';

export interface LatLon {
  lat: number;
  lon: number;
}

/** Vald restaurang som väntar på betyg. Avståndet sparas eftersom positionen inte gör det. */
export interface Pending extends Restaurant {
  distance?: number; // meter från där valet gjordes
}

export interface Rating {
  restaurantId: string;
  score: number; // 1–5
  date: string; // ISO
}

export interface Visit {
  restaurantId: string;
  date: string; // ISO
}

export interface Settings {
  radiusMeters: number;
  restDays: number;
  banDays: number;
  banThreshold: number; // snittbetyg <= detta → bannad
  avoidCuisines: CuisineGroup[]; // "Undvik"-filtret
  searchLocation: LatLon | null; // vald plats på kartan; null = GPS
  badWeatherNearby: boolean; // "Nära vid dåligt väder"
}

export interface State {
  ratings: Rating[];
  visits: Visit[];
  pending: Pending | null; // vald men ej betygsatt
  settings: Settings;
}

/** En lyckad hämtning för en plats, så appen funkar när Google Places inte svarar. */
export interface RestaurantCache {
  lat: number;
  lon: number;
  radius: number;
  fetchedAt: string; // ISO
  restaurants: Restaurant[];
}

const KEY = 'lunchslumpen';
export const KNOWN_KEY = 'lunchslumpen.known';
const CACHE_KEY = 'lunchslumpen.cache';
const CACHE_VERSION = 4; // 4 = typer, öppettider, servesLunch och flera platser. Höj när formatet, källan eller filtret ändras.
const MAX_CACHE_ENTRIES = 5;

export const defaultSettings: Settings = {
  radiusMeters: 1000,
  restDays: 30,
  banDays: 180,
  banThreshold: 2,
  avoidCuisines: [],
  searchLocation: null,
  badWeatherNearby: false,
};

export function emptyState(): State {
  return { ratings: [], visits: [], pending: null, settings: defaultSettings };
}

export function load(): State {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<State>;
      const settings = { ...defaultSettings, ...(parsed.settings ?? {}) };
      return {
        ratings: parsed.ratings ?? [],
        visits: parsed.visits ?? [],
        pending: parsed.pending ?? null,
        settings: {
          ...settings,
          searchLocation: isLatLon(settings.searchLocation) ? settings.searchLocation : null,
        },
      };
    }
  } catch {
    // korrupt data → börja om
  }
  return emptyState();
}

export function save(state: State): void {
  localStorage.setItem(KEY, JSON.stringify(state));
}

/** Alla användbara cachade listor (rätt version och format), nyast först. */
export function loadCache(): RestaurantCache[] {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return [];
    const c = JSON.parse(raw) as { version?: number; entries?: unknown };
    if (c.version !== CACHE_VERSION || !Array.isArray(c.entries)) return [];
    return (c.entries as RestaurantCache[]).filter(
      (e) =>
        typeof e?.lat === 'number' &&
        typeof e.lon === 'number' &&
        typeof e.radius === 'number' &&
        typeof e.fetchedAt === 'string' &&
        Array.isArray(e.restaurants),
    );
  } catch {
    return []; // korrupt cache → behandla som saknad
  }
}

/**
 * Sparar en lista. Listor som `replaces` godkänner (samma plats och radie) tas bort,
 * och finns fler än MAX_CACHE_ENTRIES försvinner de äldsta.
 */
export function saveCache(
  entry: RestaurantCache,
  replaces: (existing: RestaurantCache) => boolean,
): void {
  const entries = [entry, ...loadCache().filter((e) => !replaces(e))]
    .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
    .slice(0, MAX_CACHE_ENTRIES);
  // Är localStorage fullt släpps de äldsta listorna tills det får plats.
  while (entries.length > 0) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ version: CACHE_VERSION, entries }));
      return;
    } catch {
      entries.pop();
    }
  }
}

/** Tömmer all sparad data: state (inkl. sökplats), kända restaurangnamn och restaurangcachen. */
export function clearAll(): void {
  localStorage.removeItem(KEY);
  localStorage.removeItem(KNOWN_KEY);
  localStorage.removeItem(CACHE_KEY);
}

function isLatLon(v: unknown): v is LatLon {
  const p = v as LatLon | null;
  return !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
}
