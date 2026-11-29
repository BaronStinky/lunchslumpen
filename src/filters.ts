import type { CuisineGroup, OpeningPeriod, Restaurant } from './storage';

/** Köksgrupper för "Undvik", mappade mot Google Places typer (Table A). */
export const CUISINE_GROUPS: { id: CuisineGroup; label: string; types: string[] }[] = [
  { id: 'pizza', label: 'Pizza', types: ['pizza_restaurant'] },
  {
    id: 'burger',
    label: 'Hamburgare',
    types: ['hamburger_restaurant', 'fast_food_restaurant'],
  },
  {
    id: 'asian',
    label: 'Asiatiskt',
    types: [
      'asian_restaurant',
      'sushi_restaurant',
      'thai_restaurant',
      'chinese_restaurant',
      'japanese_restaurant',
      'korean_restaurant',
      'vietnamese_restaurant',
      'ramen_restaurant',
      'indonesian_restaurant',
      'noodle_shop',
      'dim_sum_restaurant',
      'chinese_noodle_restaurant',
      'dumpling_restaurant',
      'asian_fusion_restaurant',
    ],
  },
  {
    id: 'indian',
    label: 'Indiskt',
    types: ['indian_restaurant', 'north_indian_restaurant', 'south_indian_restaurant'],
  },
  {
    id: 'middleEastern',
    label: 'Mellanöstern/kebab',
    types: [
      'middle_eastern_restaurant',
      'lebanese_restaurant',
      'turkish_restaurant',
      'kebab_shop',
      'shawarma_restaurant',
      'gyro_restaurant',
      'falafel_restaurant',
      'persian_restaurant',
    ],
  },
  { id: 'italian', label: 'Italienskt', types: ['italian_restaurant'] },
  {
    id: 'mexican',
    label: 'Mexikanskt',
    types: ['mexican_restaurant', 'taco_restaurant', 'burrito_restaurant', 'tex_mex_restaurant'],
  },
];

const GROUP_BY_TYPE = new Map(
  CUISINE_GROUPS.flatMap((g) => g.types.map((t) => [t, g.id] as const)),
);

/**
 * Köksgrupperna ett ställe hör till. Huvudtypen gäller i första hand; hör den inte
 * till någon grupp (t.ex. "restaurant", "bar") avgör de övriga typerna.
 */
export function cuisineGroups(r: Restaurant): Set<CuisineGroup> {
  const primary = r.primaryType ? GROUP_BY_TYPE.get(r.primaryType) : undefined;
  if (primary) return new Set([primary]);
  const groups = new Set<CuisineGroup>();
  for (const t of r.types ?? []) {
    const g = GROUP_BY_TYPE.get(t);
    if (g) groups.add(g);
  }
  return groups;
}

/** Ställen utan någon känd köktyp släpps alltid igenom. */
export function passesCuisine(r: Restaurant, avoid: CuisineGroup[]): boolean {
  if (avoid.length === 0) return true;
  const groups = cuisineGroups(r);
  return !avoid.some((g) => groups.has(g));
}

const WEEK_MIN = 7 * 1440;
const TIME_ZONE = 'Europe/Stockholm';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Minuter sedan söndag 00:00 i Stockholm (samma veckodagsnumrering som Google: 0 = söndag). */
export function stockholmWeekMinute(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = WEEKDAYS.indexOf(get('weekday'));
  return day * 1440 + Number(get('hour')) * 60 + Number(get('minute'));
}

/**
 * Har stället öppet nu och minst `marginMin` minuter till? Räknas lokalt från
 * regularOpeningHours.periods eftersom openNow blir inaktuellt i cachen.
 * Ställen utan öppettider släpps igenom.
 */
export function isOpenFor(r: Restaurant, now: Date, marginMin: number): boolean {
  const periods = r.periods;
  if (!periods || periods.length === 0) return true;
  // Google: saknas close är stället öppet dygnet runt.
  if (periods.some((p) => !p.close)) return true;

  const t = stockholmWeekMinute(now);
  return openIntervals(periods).some(([s, e]) => s <= t && t + marginMin <= e);
}

/**
 * När stället stänger, för intervallet som pågår nu (Stockholmstid).
 * 'allDay' om det är öppet dygnet runt, null om öppettider saknas eller det är stängt nu.
 */
export function closingTime(
  r: Restaurant,
  now: Date,
): { hour: number; minute: number } | 'allDay' | null {
  const periods = r.periods;
  if (!periods || periods.length === 0) return null;
  if (periods.some((p) => !p.close)) return 'allDay';

  const t = stockholmWeekMinute(now);
  const current = openIntervals(periods).find(([s, e]) => s <= t && t < e);
  if (!current) return null;
  // Hänger intervallen ihop hela veckan runt är det i praktiken dygnet runt.
  if (current[1] - current[0] >= WEEK_MIN) return 'allDay';
  const minuteOfDay = ((current[1] % 1440) + 1440) % 1440;
  return { hour: Math.floor(minuteOfDay / 60), minute: minuteOfDay % 60 };
}

/** Öppetperioderna som sammanslagna intervall i veckominuter, med kopior en vecka bakåt och framåt. */
function openIntervals(periods: OpeningPeriod[]): [number, number][] {
  const base: [number, number][] = periods.map((p) => {
    const start = toWeekMinute(p.open);
    let end = toWeekMinute(p.close!);
    if (end <= start) end += WEEK_MIN; // över midnatt in i nästa vecka (lör → sön)
    return [start, end];
  });
  // Kopior en vecka bakåt och framåt så att intervall runt veckoskiftet täcks.
  const intervals = base
    .flatMap(([s, e]) => [
      [s - WEEK_MIN, e - WEEK_MIN],
      [s, e],
      [s + WEEK_MIN, e + WEEK_MIN],
    ])
    .sort((a, b) => a[0] - b[0]);

  // Slå ihop intervall som möts, t.ex. stänger 23:59 och öppnar 00:00 dagen efter.
  const merged: [number, number][] = [];
  for (const [s, e] of intervals) {
    const last = merged.at(-1);
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

function toWeekMinute(p: OpeningPeriod['open']): number {
  return p.day * 1440 + (p.hour ?? 0) * 60 + (p.minute ?? 0);
}

/** Bara ställen som uttryckligen inte serverar lunch utesluts. */
export function passesLunch(r: Restaurant): boolean {
  return r.servesLunch !== false;
}
