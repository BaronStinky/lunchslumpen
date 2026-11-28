import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { CUISINE_GROUPS, isOpenFor, passesCuisine, passesLunch } from './filters';
import { fetchRestaurants, MissingApiKeyError } from './places';
import { badWeatherReason } from './weather';
import {
  averageScore,
  distanceMeters,
  exclusionReason,
  pickRandom,
} from './picker';
import {
  clearAll,
  emptyState,
  KNOWN_KEY,
  load,
  loadCache,
  save,
  saveCache,
  type CuisineGroup,
  type LatLon,
  type Restaurant,
  type RestaurantCache,
  type State,
} from './storage';

// Leaflet laddas bara när kartan öppnas.
const MapPicker = lazy(() => import('./MapPicker'));
const STOCKHOLM: LatLon = { lat: 59.334, lon: 18.063 };

type Phase =
  | { kind: 'idle' }
  | { kind: 'locating' }
  | { kind: 'searching' }
  | {
      kind: 'candidate';
      restaurant: Restaurant;
      pool: Restaurant[];
      origin: Coords;
      staleSince?: string; // satt när hämtningen föll och vi använder en gammal cache
      weatherNote?: string; // satt när dåligt väder begränsade urvalet
    }
  | { kind: 'error'; message: string };

interface Coords extends LatLon {
  accuracy?: number; // meter, bara för GPS-positioner
}

/** Kartans läge: stängd, väntar på GPS för att centrera, eller öppen från en startpunkt. */
type MapState = null | 'locating' | LatLon;

const CACHE_MAX_AGE_MS = 7 * 86_400_000;
const CACHE_MAX_DISTANCE_M = 300;
/** Sämre GPS-noggrannhet än så här visas som "Osäker position". */
const ACCURACY_WARN_M = 100;
/** Sämre GPS-noggrannhet än så här sparas inte i cachen – listan kan vara från fel plats. */
const ACCURACY_NO_CACHE_M = 300;
/** Ställen som stänger inom så här många minuter räknas som stängda. */
const CLOSING_MARGIN_MIN = 45;
/** Vid dåligt väder slumpas bara bland så här många av de närmaste. */
const BAD_WEATHER_NEAREST = 5;

export default function App() {
  const [state, setState] = useState<State>(load);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [showHistory, setShowHistory] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [map, setMap] = useState<MapState>(null);

  useEffect(() => save(state), [state]);

  // Namn på restauranger vi sett, så historiken kan visa namn även utan nätverk.
  const [known, setKnown] = useState<Record<string, Restaurant>>(() => {
    try {
      return JSON.parse(localStorage.getItem(KNOWN_KEY) ?? '{}');
    } catch {
      return {};
    }
  });
  useEffect(() => {
    localStorage.setItem(KNOWN_KEY, JSON.stringify(known));
  }, [known]);

  // "Säker? Tryck igen" återgår efter 3 sekunder om man inte trycker igen.
  useEffect(() => {
    if (!confirmClear) return;
    const timer = setTimeout(() => setConfirmClear(false), 3_000);
    return () => clearTimeout(timer);
  }, [confirmClear]);

  async function roll() {
    // En vald plats ersätter GPS helt – då frågar appen inte efter position alls.
    let origin: Coords;
    const chosen = state.settings.searchLocation;
    if (chosen) {
      origin = { lat: chosen.lat, lon: chosen.lon };
    } else {
      setPhase({ kind: 'locating' });
      try {
        origin = await getPosition();
      } catch {
        setPhase({ kind: 'error', message: 'Kunde inte hämta din position. Tillåt platsåtkomst och försök igen.' });
        return;
      }
    }

    // Vädret hämtas parallellt med restaurangerna.
    const weather = weatherFor(origin);

    // En cache duger om den hämtades nära härifrån med samma radie. Den närmaste vinner.
    const radius = state.settings.radiusMeters;
    const sameArea = (c: RestaurantCache) =>
      c.radius === radius &&
      distanceMeters(c.lat, c.lon, origin.lat, origin.lon) <= CACHE_MAX_DISTANCE_M;
    const cache =
      loadCache()
        .filter(sameArea)
        .sort(
          (a, b) =>
            distanceMeters(a.lat, a.lon, origin.lat, origin.lon) -
            distanceMeters(b.lat, b.lon, origin.lat, origin.lon),
        )[0] ?? null;

    let pool: Restaurant[];
    let staleSince: string | undefined;
    if (cache && Date.now() - new Date(cache.fetchedAt).getTime() < CACHE_MAX_AGE_MS) {
      pool = cache.restaurants;
    } else {
      setPhase({ kind: 'searching' });
      try {
        pool = await fetchRestaurants(origin.lat, origin.lon, radius);
        // Tomma svar sparas inte – annars skulle "inga restauranger" fastna i en vecka.
        // Inte heller svar från en grov position, som annars kunde ge fel område i en vecka.
        const precise = origin.accuracy === undefined || origin.accuracy <= ACCURACY_NO_CACHE_M;
        if (pool.length > 0 && precise) {
          saveCache(
            {
              lat: origin.lat,
              lon: origin.lon,
              radius,
              fetchedAt: new Date().toISOString(),
              restaurants: pool,
            },
            sameArea, // ersätter listan för samma område i stället för att lägga till en till
          );
        }
      } catch (e) {
        if (e instanceof MissingApiKeyError) {
          // Konfigurationsfel – ska synas, inte döljas bakom en gammal cache.
          setPhase({
            kind: 'error',
            message: 'Google Places-nyckel saknas. Bygg appen med VITE_GOOGLE_PLACES_KEY satt.',
          });
          return;
        }
        if (!cache) {
          setPhase({ kind: 'error', message: 'Kunde inte hämta restauranger. Försök igen om en stund.' });
          return;
        }
        // Hämtningen föll men vi har en äldre lista härifrån – bättre än ingenting.
        pool = cache.restaurants;
        staleSince = cache.fetchedAt;
      }
    }

    setKnown((k) => ({ ...k, ...Object.fromEntries(pool.map((r) => [r.id, r])) }));
    // En cache kan vara hämtad upp till CACHE_MAX_DISTANCE_M bort, så radien räknas om härifrån.
    const inRange = pool.filter(
      (r) => distanceMeters(origin.lat, origin.lon, r.lat, r.lon) <= radius,
    );
    // Knappen ska vara låst även när listan kom ur cachen och bara vädret återstår.
    setPhase({ kind: 'searching' });
    rollFrom(inRange, origin, staleSince, await weather);
  }

  /** Dåligt väder vid sökplatsen, eller null. Hämtas bara när inställningen är på. */
  function weatherFor(origin: LatLon): Promise<string | null> {
    return state.settings.badWeatherNearby ? badWeatherReason(origin) : Promise.resolve(null);
  }

  /**
   * Filtren tillämpas här med aktuell tid, både vid första slumpningen och vid "Slumpa om".
   * Vid dåligt väder slumpas bara bland de närmaste som finns kvar efter alla andra filter.
   */
  function rollFrom(
    pool: Restaurant[],
    origin: Coords,
    staleSince: string | undefined,
    badWeather: string | null,
  ) {
    const now = new Date();
    const { avoidCuisines, radiusMeters } = state.settings;
    const fail = (message: string) => setPhase({ kind: 'error', message });
    const matching = avoidCuisines.length > 0 ? ' som matchar filtret' : '';

    if (pool.length === 0) return fail(`Inga restauranger inom ${radiusMeters} m.`);
    const byCuisine = pool.filter((r) => passesCuisine(r, avoidCuisines));
    if (byCuisine.length === 0) return fail('Inga ställen som matchar filtret. Undvik färre kök.');
    const open = byCuisine.filter((r) => isOpenFor(r, now, CLOSING_MARGIN_MIN));
    if (open.length === 0) return fail(`Inga öppna ställen${matching} just nu.`);
    const lunch = open.filter(passesLunch);
    if (lunch.length === 0) return fail(`Inga öppna lunchställen${matching} just nu.`);

    const eligible = lunch.filter((r) => exclusionReason(r.id, state, now) === null);
    if (eligible.length === 0) {
      return fail(
        `Alla ${lunch.length} öppna ställen${matching} vilar eller är bannade just nu. Öka radien eller vänta.`,
      );
    }
    const dist = (r: Restaurant) => distanceMeters(origin.lat, origin.lon, r.lat, r.lon);
    const candidates = badWeather
      ? [...eligible].sort((a, b) => dist(a) - dist(b)).slice(0, BAD_WEATHER_NEAREST)
      : eligible;

    const pick = pickRandom(candidates, state, now)!; // alla kandidater är redan valbara
    setPhase({
      kind: 'candidate',
      restaurant: pick,
      pool,
      origin,
      staleSince,
      weatherNote: badWeather ? `${badWeather} – väljer bland de närmaste` : undefined,
    });
  }

  function toggleAvoid(group: CuisineGroup) {
    const current = state.settings.avoidCuisines;
    updateSetting(
      'avoidCuisines',
      current.includes(group) ? current.filter((g) => g !== group) : [...current, group],
    );
  }

  function accept(r: Restaurant, origin: Coords) {
    const distance = Math.round(distanceMeters(origin.lat, origin.lon, r.lat, r.lon));
    setState((s) => ({
      ...s,
      pending: { ...r, distance },
      visits: [...s.visits, { restaurantId: r.id, date: new Date().toISOString() }],
    }));
    setPhase({ kind: 'idle' });
  }

  function rate(score: number) {
    const r = state.pending;
    if (!r) return;
    setState((s) => ({
      ...s,
      pending: null,
      ratings: [...s.ratings, { restaurantId: r.id, score, date: new Date().toISOString() }],
    }));
  }

  function skipRating() {
    setState((s) => ({ ...s, pending: null }));
  }

  /** Tar bort besöket som "Vi går hit" registrerade, och därmed vilan. */
  function undoVisit() {
    setState((s) => {
      if (!s.pending) return s;
      const id = s.pending.id;
      const i = s.visits.findLastIndex((v) => v.restaurantId === id);
      return {
        ...s,
        pending: null,
        visits: i === -1 ? s.visits : s.visits.filter((_, j) => j !== i),
      };
    });
    setPhase({ kind: 'idle' });
  }

  function clearData() {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    clearAll();
    setState(emptyState());
    setKnown({});
    setPhase({ kind: 'idle' });
    setShowHistory(false);
    setConfirmClear(false);
    setMap(null);
  }

  function updateSetting<K extends keyof State['settings']>(key: K, value: State['settings'][K]) {
    setState((s) => ({ ...s, settings: { ...s.settings, [key]: value } }));
    // Ett visat förslag bygger på den gamla radien/platsen – "Slumpa om" får inte fortsätta i den listan.
    if (key === 'radiusMeters' || key === 'searchLocation') setPhase({ kind: 'idle' });
  }

  /** Centrerar på vald plats, annars GPS, annars Stockholm. */
  async function openMap() {
    const chosen = state.settings.searchLocation;
    if (chosen) return setMap(chosen);
    setMap('locating');
    try {
      const { lat, lon } = await getPosition();
      setMap((m) => (m === 'locating' ? { lat, lon } : m));
    } catch {
      setMap((m) => (m === 'locating' ? STOCKHOLM : m));
    }
  }

  function chooseLocation(location: LatLon) {
    updateSetting('searchLocation', location);
    setMap(null);
  }

  const history = useMemo(() => {
    const ids = new Set([
      ...state.visits.map((v) => v.restaurantId),
      ...state.ratings.map((r) => r.restaurantId),
    ]);
    return [...ids]
      .map((id) => ({
        id,
        name: known[id]?.name ?? id,
        avg: averageScore(state.ratings, id),
        count: state.ratings.filter((r) => r.restaurantId === id).length,
        status: exclusionReason(id, state),
        lastVisit: state.visits
          .filter((v) => v.restaurantId === id)
          .map((v) => v.date)
          .sort()
          .at(-1),
      }))
      .sort((a, b) => (b.lastVisit ?? '').localeCompare(a.lastVisit ?? ''));
  }, [state, known]);

  return (
    <main>
      <h1>Lunchslumpen</h1>

      {state.pending ? (
        <section className="card">
          <p className="label">Dagens lunch</p>
          <h2>{state.pending.name}</h2>
          {state.pending.distance !== undefined && (
            <p className="muted">{state.pending.distance} m bort</p>
          )}
          <Links restaurant={state.pending} />
          <p className="rate-label">Hur var det?</p>
          <div className="stars">
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} className="star" onClick={() => rate(n)} aria-label={`${n} av 5`}>
                {n}
              </button>
            ))}
          </div>
          <div className="secondary">
            <button className="link" onClick={skipRating}>
              Vi gick aldrig dit
            </button>
            <button className="link" onClick={undoVisit}>
              Ångra
            </button>
          </div>
        </section>
      ) : phase.kind === 'candidate' ? (
        <Candidate
          restaurant={phase.restaurant}
          origin={phase.origin}
          onAccept={() => accept(phase.restaurant, phase.origin)}
          onReroll={async () =>
            rollFrom(phase.pool, phase.origin, phase.staleSince, await weatherFor(phase.origin))
          }
          poolSize={phase.pool.length}
          staleSince={phase.staleSince}
          weatherNote={phase.weatherNote}
        />
      ) : (
        <section className="card center">
          {phase.kind === 'error' && <p className="error">{phase.message}</p>}
          <button
            className="primary"
            onClick={roll}
            disabled={phase.kind === 'locating' || phase.kind === 'searching'}
          >
            {phase.kind === 'locating'
              ? 'Hämtar position…'
              : phase.kind === 'searching'
                ? 'Letar restauranger…'
                : 'Var ska vi käka?'}
          </button>
          {state.settings.searchLocation ? (
            <>
              <p className="chosen">📍 Söker från vald plats</p>
              <p className="muted">Inom {state.settings.radiusMeters} m från platsen.</p>
              <button className="link" onClick={() => updateSetting('searchLocation', null)}>
                Använd min position
              </button>
              {' · '}
            </>
          ) : (
            <p className="muted">Inom {state.settings.radiusMeters} m från där du står.</p>
          )}
          <button className="link" onClick={openMap}>
            Välj på karta
          </button>
        </section>
      )}

      {map === 'locating' && (
        <div className="map-overlay map-loading">
          <p className="muted">Hämtar position…</p>
          <button onClick={() => setMap(null)}>Avbryt</button>
        </div>
      )}
      {map && map !== 'locating' && (
        <Suspense
          fallback={
            <div className="map-overlay map-loading">
              <p className="muted">Laddar karta…</p>
            </div>
          }
        >
          <MapPicker
            start={map}
            radius={state.settings.radiusMeters}
            onConfirm={chooseLocation}
            onCancel={() => setMap(null)}
          />
        </Suspense>
      )}

      <section className="settings">
        <label>
          Radie
          <select
            value={state.settings.radiusMeters}
            onChange={(e) => updateSetting('radiusMeters', Number(e.target.value))}
          >
            {[300, 500, 750, 1000, 1500, 2000].map((m) => (
              <option key={m} value={m}>
                {m} m
              </option>
            ))}
          </select>
        </label>
        <label>
          Vila
          <select
            value={state.settings.restDays}
            onChange={(e) => updateSetting('restDays', Number(e.target.value))}
          >
            {[7, 14, 30, 60].map((d) => (
              <option key={d} value={d}>
                {d} dagar
              </option>
            ))}
          </select>
        </label>
      </section>

      <label className="check">
        <input
          type="checkbox"
          checked={state.settings.badWeatherNearby}
          onChange={(e) => updateSetting('badWeatherNearby', e.target.checked)}
        />
        Nära vid dåligt väder
      </label>

      <section className="avoid">
        <p className="avoid-label">Undvik</p>
        <div className="chips">
          {CUISINE_GROUPS.map((g) => {
            const on = state.settings.avoidCuisines.includes(g.id);
            return (
              <button
                key={g.id}
                className={on ? 'chip on' : 'chip'}
                aria-pressed={on}
                onClick={() => toggleAvoid(g.id)}
              >
                {g.label}
              </button>
            );
          })}
        </div>
      </section>

      {history.length > 0 && (
        <section>
          <button className="link" onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? 'Dölj historik' : `Historik (${history.length})`}
          </button>
          {showHistory && (
            <ul className="history">
              {history.map((h) => (
                <li key={h.id}>
                  <span className="name">{h.name}</span>
                  <span className="meta">
                    {h.avg !== null ? `${h.avg.toFixed(1)} (${h.count})` : '–'}
                    {h.status === 'resting' && ' · vilar'}
                    {h.status === 'banned' && ' · bannad'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <footer className="footer">
        <button className="link small" onClick={clearData}>
          {confirmClear ? 'Säker? Tryck igen' : 'Rensa all data'}
        </button>
      </footer>
    </main>
  );
}

function Candidate({
  restaurant: r,
  origin,
  onAccept,
  onReroll,
  poolSize,
  staleSince,
  weatherNote,
}: {
  restaurant: Restaurant;
  origin: Coords;
  onAccept: () => void;
  onReroll: () => void;
  poolSize: number;
  staleSince?: string;
  weatherNote?: string;
}) {
  const dist = Math.round(distanceMeters(origin.lat, origin.lon, r.lat, r.lon));
  return (
    <section className="card">
      <p className="label">Dagens lunch</p>
      <h2>{r.name}</h2>
      <p className="muted">
        {dist} m bort
        {r.cuisine && ` · ${r.cuisine}`}
      </p>
      {weatherNote && <p className="weather">{weatherNote}</p>}
      <div className="actions">
        <button className="primary" onClick={onAccept}>
          Vi går hit
        </button>
        <button onClick={onReroll}>Slumpa om</button>
      </div>
      <Links restaurant={r} />
      <p className="muted small">{poolSize} restauranger i området</p>
      {origin.accuracy !== undefined && origin.accuracy > ACCURACY_WARN_M && (
        <p className="muted small">Osäker position (±{Math.round(origin.accuracy)} m)</p>
      )}
      {staleSince && (
        <p className="muted small">
          Använder sparad lista från{' '}
          {new Date(staleSince).toLocaleDateString('sv-SE', { day: 'numeric', month: 'long' })}
        </p>
      )}
    </section>
  );
}

function Links({ restaurant: r }: { restaurant: Restaurant }) {
  // Ett väntande besök sparat före bytet till Google Places har ett id som inte är ett place id.
  const placeId = r.id.includes('/') ? '' : `&destination_place_id=${encodeURIComponent(r.id)}`;
  const maps = `https://www.google.com/maps/dir/?api=1&destination=${r.lat},${r.lon}${placeId}&travelmode=walking`;
  return (
    <p className="links">
      <a href={maps} target="_blank" rel="noreferrer">
        Vägbeskrivning
      </a>
      {r.website && (
        <>
          {' · '}
          <a href={r.website} target="_blank" rel="noreferrer">
            Hemsida
          </a>
        </>
      )}
    </p>
  );
}

function getPosition(): Promise<Coords> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('no geolocation'));
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        }),
      reject,
      // maximumAge 0: en sparad position kan vara en grov nätverksposition från tidigare.
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 },
    );
  });
}
