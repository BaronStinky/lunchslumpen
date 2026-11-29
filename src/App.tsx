import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { closingTime, CUISINE_GROUPS, isOpenFor, passesCuisine, passesLunch } from './filters';
import { fetchRestaurants, MissingApiKeyError } from './places';
import { badWeatherReason, type BadWeather } from './weather';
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
      weather?: BadWeather; // satt när dåligt väder begränsade urvalet
    }
  | { kind: 'error'; message: string }
  | { kind: 'inaccurate'; accuracy: number }; // GPS hittade ingen tillräckligt exakt position

interface Coords extends LatLon {
  accuracy?: number; // meter, bara för GPS-positioner
}

/** Kartans läge: stängd, väntar på GPS för att centrera, eller öppen från en startpunkt. */
type MapState = null | 'locating' | LatLon;

const CACHE_MAX_AGE_MS = 7 * 86_400_000;
const CACHE_MAX_DISTANCE_M = 300;
/**
 * GPS-positioner med sämre noggrannhet än så här används inte: appen slumpar inte
 * och sparar aldrig en lista i cachen från en sådan position.
 */
const GPS_MAX_ACCURACY_M = 150;
/** Så länge väntar appen på en tillräckligt exakt GPS-position. */
const GPS_WAIT_MS = 10_000;
/** Ställen som stänger inom så här många minuter räknas som stängda. */
const CLOSING_MARGIN_MIN = 45;
/** Vid dåligt väder slumpas bara bland så här många av de närmaste. */
const BAD_WEATHER_NEAREST = 5;
/** Gångtempo för ungefärlig gångtid. */
const WALK_M_PER_MIN = 80;

const RADIUS_OPTIONS = [300, 500, 750, 1000, 1500, 2000];
const REST_OPTIONS = [7, 14, 30, 60];

const WEATHER_TEXT: Record<BadWeather, string> = {
  thunder: 'Åska ute',
  snow: 'Snöar ute',
  rain: 'Regnar ute',
  wind: 'Blåsigt ute',
  cold: 'Kallt ute',
};

export default function App() {
  const [state, setState] = useState<State>(load);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [showHistory, setShowHistory] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [map, setMap] = useState<MapState>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  // Listan från senaste slumpningen, bara i minnet, för raden "X ställen i närheten".
  const [lastPool, setLastPool] = useState<Restaurant[] | null>(null);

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
        origin = await getAccuratePosition();
      } catch (e) {
        // För grov position: slumpa inte, en lista härifrån kan vara från fel område.
        if (e instanceof InaccuratePositionError) {
          setPhase({ kind: 'inaccurate', accuracy: e.accuracy });
          return;
        }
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
        const precise = origin.accuracy === undefined || origin.accuracy <= GPS_MAX_ACCURACY_M;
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
  function weatherFor(origin: LatLon): Promise<BadWeather | null> {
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
    badWeather: BadWeather | null,
  ) {
    setLastPool(pool);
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
      weather: badWeather ?? undefined,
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
    setLastPool(null);
  }

  function updateSetting<K extends keyof State['settings']>(key: K, value: State['settings'][K]) {
    setState((s) => ({ ...s, settings: { ...s.settings, [key]: value } }));
    // Ett visat förslag bygger på den gamla radien/platsen – "Slumpa om" får inte fortsätta i den listan.
    if (key === 'radiusMeters' || key === 'searchLocation') {
      setPhase({ kind: 'idle' });
      setLastPool(null);
    }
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

  const busy = phase.kind === 'locating' || phase.kind === 'searching';
  const chosen = state.settings.searchLocation;
  const restingCount = lastPool?.filter((r) => exclusionReason(r.id, state) !== null).length ?? 0;
  const avoidLabels = CUISINE_GROUPS.filter((g) => state.settings.avoidCuisines.includes(g.id));
  const recent = history.filter((h) => h.lastVisit).slice(0, 3);

  let screen: ReactNode;
  if (state.pending) {
    const p = state.pending;
    const lastVisit = state.visits
      .filter((v) => v.restaurantId === p.id)
      .map((v) => v.date)
      .sort()
      .at(-1);
    const banMonths = Math.round(state.settings.banDays / 30);
    screen = (
      <>
        <header className="topbar">
          <Logo />
        </header>
        <section className="card rate-card">
          <p className="eyebrow">Hur var lunchen på</p>
          <h2 className="big-name">{p.name}</h2>
          <p className="muted">
            {[lastVisit && relativeDay(lastVisit), p.distance !== undefined && `${p.distance} m bort`]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <Links restaurant={p} />
          <div className="score-grid">
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} className="score" onClick={() => rate(n)} aria-label={`${n} av 5`}>
                {n}
              </button>
            ))}
          </div>
          <div className="score-labels">
            <span>Aldrig igen</span>
            <span>Riktigt gott!</span>
          </div>
          <p className="muted small">
            Snitt {state.settings.banThreshold} eller lägre? Då får stället vila i {banMonths}{' '}
            månader innan det får en ny chans.
          </p>
        </section>
        <div className="button-row">
          <button className="btn" onClick={skipRating}>
            Vi gick aldrig dit
          </button>
          <button className="btn" onClick={undoVisit}>
            Ångra
          </button>
        </div>
      </>
    );
  } else if (phase.kind === 'candidate') {
    screen = (
      <Candidate
        restaurant={phase.restaurant}
        origin={phase.origin}
        average={averageScore(state.ratings, phase.restaurant.id)}
        onBack={() => setPhase({ kind: 'idle' })}
        onAccept={() => accept(phase.restaurant, phase.origin)}
        onReroll={async () =>
          rollFrom(phase.pool, phase.origin, phase.staleSince, await weatherFor(phase.origin))
        }
        poolSize={phase.pool.length}
        staleSince={phase.staleSince}
        weather={phase.weather}
      />
    );
  } else {
    const avoidCount = state.settings.avoidCuisines.length;
    screen = (
      <>
        <header className="topbar">
          <Logo />
          <button
            className="icon-btn"
            onClick={() => setSheetOpen(true)}
            aria-label={avoidCount > 0 ? `Filter, ${avoidCount} aktiva` : 'Filter'}
          >
            <Icon name="sliders" />
            {avoidCount > 0 && <span className="badge">{avoidCount}</span>}
          </button>
        </header>

        <button className="place-pill" onClick={openMap}>
          <Icon name="pin" size={20} />
          <span className="place-text">
            <strong>{chosen ? 'Vald plats' : 'Din position'}</strong>
            <span className="muted"> · inom {state.settings.radiusMeters} m</span>
          </span>
          <span className="place-change">Byt</span>
        </button>

        <section className="hero">
          <p className="muted hero-kicker">Magen kurrar?</p>
          <h1 className="hero-title">Var ska vi käka?</h1>
          {phase.kind === 'error' && (
            <div className="card error-card" role="alert">
              {phase.message}
            </div>
          )}
          {phase.kind === 'inaccurate' && (
            <div className="card error-card inaccurate-card" role="alert">
              <p>Vi hittar inte din position exakt (±{Math.round(phase.accuracy)} m).</p>
              <div className="button-row">
                <button className="btn primary" onClick={roll}>
                  Försök igen
                </button>
                <button className="btn" onClick={openMap}>
                  Välj på karta
                </button>
              </div>
              <p className="muted small">Tips: tillåt exakt plats för sidan i webbläsaren.</p>
            </div>
          )}
          <button className="roll-btn" onClick={roll} disabled={busy}>
            <Icon name="dice" size={56} />
            <span>Slumpa!</span>
          </button>
          <p className="status" aria-live="polite">
            {phase.kind === 'locating'
              ? 'Söker din position…'
              : phase.kind === 'searching'
                ? 'Letar restauranger…'
                : ''}
          </p>
          {lastPool && !busy && (
            <p className="muted small">
              {lastPool.length} ställen i närheten
              {restingCount > 0 && ` · ${restingCount} vilar`}
            </p>
          )}
        </section>

        {avoidLabels.length > 0 && (
          <section className="avoid-row">
            <span className="muted small">Undviker</span>
            {avoidLabels.map((g) => (
              <span key={g.id} className="chip dark">
                {g.label}
              </span>
            ))}
          </section>
        )}

        {history.length > 0 && (
          <section className="card recent">
            <div className="recent-head">
              <h3>Senaste luncherna</h3>
              <button className="text-btn" onClick={() => setShowHistory((v) => !v)}>
                {showHistory ? 'Dölj historik' : 'Historik →'}
              </button>
            </div>
            {!showHistory &&
              recent.map((h) => (
                <div key={h.id} className="recent-item">
                  <div>
                    <p className="recent-name">{h.name}</p>
                    <p className="muted small">{relativeDay(h.lastVisit!)}</p>
                  </div>
                  {h.avg !== null ? (
                    <span className="score-pill">
                      <Icon name="star" size={14} filled />
                      {formatScore(h.avg)}
                    </span>
                  ) : (
                    <span className="muted small">Ej betygsatt</span>
                  )}
                </div>
              ))}
            {showHistory && (
              <ul className="history">
                {history.map((h) => (
                  <li key={h.id}>
                    <span className="name">{h.name}</span>
                    <span className="meta">
                      {h.avg !== null ? `${formatScore(h.avg)} (${h.count})` : '–'}
                      {h.status === 'resting' && ' · vilar'}
                      {h.status === 'banned' && ' · bannad'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </>
    );
  }

  return (
    <main>
      {screen}

      {sheetOpen && (
        <div className="sheet-backdrop" onClick={() => setSheetOpen(false)}>
          <section
            className="sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Filter och inställningar"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sheet-head">
              <h2>Filter</h2>
              <button className="icon-btn" onClick={() => setSheetOpen(false)} aria-label="Stäng">
                <Icon name="x" />
              </button>
            </div>

            <div className="field">
              <p className="field-label">Undvik</p>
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
                      {on && <Icon name="x" size={14} />}
                      {g.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="field">
              <p className="field-label">Hur långt bort?</p>
              <Segmented
                options={RADIUS_OPTIONS}
                value={state.settings.radiusMeters}
                format={(m) => `${m} m`}
                onChange={(m) => updateSetting('radiusMeters', m)}
              />
            </div>

            <div className="field">
              <p className="field-label">Vila efter besök</p>
              <Segmented
                options={REST_OPTIONS}
                value={state.settings.restDays}
                format={(d) => `${d} dagar`}
                onChange={(d) => updateSetting('restDays', d)}
              />
            </div>

            <div className="field toggle-field">
              <div>
                <p className="field-label">Nära vid dåligt väder</p>
                <p className="muted small">
                  Regnar, snöar eller blåser det väljer vi bland de {BAD_WEATHER_NEAREST} närmaste.
                </p>
              </div>
              <button
                className="switch"
                role="switch"
                aria-checked={state.settings.badWeatherNearby}
                aria-label="Nära vid dåligt väder"
                onClick={() => updateSetting('badWeatherNearby', !state.settings.badWeatherNearby)}
              >
                <span className="knob" />
              </button>
            </div>

            <div className="field">
              <p className="field-label">Sök från</p>
              <p className="place-now">
                <Icon name="pin" size={18} />
                {chosen ? 'Vald plats på kartan' : 'Din position (GPS)'}
              </p>
              <div className="button-row">
                <button className="btn" onClick={openMap}>
                  Välj på karta
                </button>
                {chosen && (
                  <button className="btn" onClick={() => updateSetting('searchLocation', null)}>
                    Använd min position
                  </button>
                )}
              </div>
            </div>

            <button className="btn primary wide" onClick={() => setSheetOpen(false)}>
              Klar
            </button>
            <button className="text-btn danger" onClick={clearData}>
              {confirmClear ? 'Säker? Tryck igen' : 'Rensa all data'}
            </button>
          </section>
        </div>
      )}

      {map === 'locating' && (
        <div className="map-overlay map-loading">
          <p className="muted">Hämtar position…</p>
          <button className="btn" onClick={() => setMap(null)}>
            Avbryt
          </button>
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
    </main>
  );
}

function Candidate({
  restaurant: r,
  origin,
  average,
  onBack,
  onAccept,
  onReroll,
  poolSize,
  staleSince,
  weather,
}: {
  restaurant: Restaurant;
  origin: Coords;
  average: number | null;
  onBack: () => void;
  onAccept: () => void;
  onReroll: () => void;
  poolSize: number;
  staleSince?: string;
  weather?: BadWeather;
}) {
  const dist = Math.round(distanceMeters(origin.lat, origin.lon, r.lat, r.lon));
  const walkMin = Math.max(1, Math.round(dist / WALK_M_PER_MIN));
  const closes = closingTime(r, new Date());
  return (
    <>
      <header className="topbar result-bar">
        <button className="icon-btn" onClick={onBack} aria-label="Tillbaka">
          <Icon name="back" />
        </button>
        <h2 className="topbar-title">Dagens lunch</h2>
        <span className="icon-spacer" />
      </header>

      {weather && (
        <div className="weather-banner">
          <Icon name={weather} />
          <span>{WEATHER_TEXT[weather]} – vi valde något nära.</span>
        </div>
      )}

      <section className="card ticket">
        <div className="ticket-top">
          {(r.cuisine || r.servesLunch === true) && (
            <div className="chips">
              {r.cuisine && <span className="chip soft">{r.cuisine}</span>}
              {r.servesLunch === true && <span className="chip mustard">Serverar lunch</span>}
            </div>
          )}
          <h2 className="ticket-name">{r.name}</h2>
          <ul className="facts">
            <li>
              <Icon name="walk" size={20} />
              {dist} m · ca {walkMin} min gång
            </li>
            {closes && (
              <li>
                <Icon name="clock" size={20} />
                {closes === 'allDay'
                  ? 'Öppet dygnet runt'
                  : `Öppet till ${pad(closes.hour)}:${pad(closes.minute)}`}
              </li>
            )}
            {average !== null && (
              <li>
                <Icon name="star" size={20} />
                Ert snitt {formatScore(average)}
              </li>
            )}
          </ul>
        </div>
        <div className="perforation" aria-hidden="true" />
        <div className="ticket-bottom">
          <Links restaurant={r} />
        </div>
      </section>

      <div className="result-actions">
        <button className="btn primary big" onClick={onAccept}>
          Vi går hit!
        </button>
        <button className="btn big" onClick={onReroll}>
          <Icon name="dice" size={22} />
          Slumpa om
        </button>
      </div>

      <div className="result-notes">
        <p className="muted small">{poolSize} restauranger i området</p>
        {staleSince && (
          <p className="muted small">
            Använder sparad lista från{' '}
            {new Date(staleSince).toLocaleDateString('sv-SE', { day: 'numeric', month: 'long' })}
          </p>
        )}
      </div>
    </>
  );
}

function Links({ restaurant: r }: { restaurant: Restaurant }) {
  // Ett väntande besök sparat före bytet till Google Places har ett id som inte är ett place id.
  const placeId = r.id.includes('/') ? '' : `&destination_place_id=${encodeURIComponent(r.id)}`;
  const maps = `https://www.google.com/maps/dir/?api=1&destination=${r.lat},${r.lon}${placeId}&travelmode=walking`;
  return (
    <div className="links">
      <a className="btn" href={maps} target="_blank" rel="noreferrer">
        <Icon name="route" size={20} />
        Vägbeskrivning
      </a>
      {r.website && (
        <a className="btn" href={r.website} target="_blank" rel="noreferrer">
          <Icon name="globe" size={20} />
          Hemsida
        </a>
      )}
    </div>
  );
}

function Segmented({
  options,
  value,
  format,
  onChange,
}: {
  options: number[];
  value: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  return (
    <div className="segmented" style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}>
      {options.map((o) => (
        <button
          key={o}
          className={o === value ? 'seg on' : 'seg'}
          aria-pressed={o === value}
          onClick={() => onChange(o)}
        >
          {format(o)}
        </button>
      ))}
    </div>
  );
}

function Logo() {
  return (
    <div className="logo">
      <span className="logo-mark">
        <Icon name="plate" size={24} />
      </span>
      <span className="logo-text">Lunchslumpen</span>
    </div>
  );
}

type IconName =
  | 'plate'
  | 'sliders'
  | 'pin'
  | 'dice'
  | 'back'
  | 'walk'
  | 'clock'
  | 'star'
  | 'route'
  | 'globe'
  | 'x'
  | BadWeather;

const ICONS: Record<IconName, ReactNode> = {
  plate: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="10" cy="12" r="2" />
      <circle cx="18" cy="18" r="2" />
    </>
  ),
  pin: (
    <>
      <path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z" />
      <circle cx="12" cy="9.5" r="2.5" />
    </>
  ),
  dice: (
    <>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <g fill="currentColor" stroke="none">
        <circle cx="8.5" cy="8.5" r="1.4" />
        <circle cx="15.5" cy="8.5" r="1.4" />
        <circle cx="12" cy="12" r="1.4" />
        <circle cx="8.5" cy="15.5" r="1.4" />
        <circle cx="15.5" cy="15.5" r="1.4" />
      </g>
    </>
  ),
  back: <path d="M15 5l-7 7 7 7" />,
  walk: (
    <>
      <circle cx="13" cy="4.5" r="1.8" />
      <path d="M9 21l2.5-6.5L14 17v4M11.5 14.5L11 9l3.5 1.5 2 3M11 9l-3 2.5V14" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  star: <path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" />,
  route: <path d="M3 11l18-8-8 18-2-8z" />,
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9M12 3c-2.5 2.6-3.8 5.6-3.8 9s1.3 6.4 3.8 9" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6L6 18" />,
  thunder: <path d="M13 2L5 13h6l-1 9 8-11h-6z" />,
  snow: <path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5L12 6l2.5-1.5M9.5 19.5L12 18l2.5 1.5" />,
  rain: (
    <>
      <path d="M7 14h10a4 4 0 0 0 0-8 5.5 5.5 0 0 0-10.5 1.5A3.3 3.3 0 0 0 7 14z" />
      <path d="M8 17l-1 3M12 17l-1 3M16 17l-1 3" />
    </>
  ),
  wind: <path d="M3 9h11a3 3 0 1 0-3-3M3 15h15a3 3 0 1 1-3 3M3 12h7" />,
  cold: (
    <>
      <path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z" />
      <path d="M12 9v7" />
    </>
  ),
};

function Icon({ name, size = 24, filled = false }: { name: IconName; size?: number; filled?: boolean }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function formatScore(avg: number): string {
  return avg.toLocaleString('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/** "Idag", "Igår" eller "N dagar sedan", räknat i kalenderdagar. */
function relativeDay(iso: string): string {
  const then = new Date(iso);
  const today = new Date();
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(today) - startOf(then)) / 86_400_000);
  if (days <= 0) return 'Idag';
  if (days === 1) return 'Igår';
  return `${days} dagar sedan`;
}

/** Ingen GPS-position inom GPS_MAX_ACCURACY_M kom i tid. `accuracy` är den bästa vi såg. */
class InaccuratePositionError extends Error {
  readonly accuracy: number;
  constructor(accuracy: number) {
    super('inaccurate position');
    this.accuracy = accuracy;
  }
}

/**
 * Bevakar positionen i upp till GPS_WAIT_MS och tar den första med noggrannhet
 * inom GPS_MAX_ACCURACY_M. Bevakningen avbryts så fort en sådan kommer.
 * Kom bara grövre positioner: InaccuratePositionError. Kom ingen alls, eller nekas
 * platsåtkomst (avbryts direkt): vanligt fel.
 */
function getAccuratePosition(): Promise<Coords> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('no geolocation'));
    let best: number | null = null;
    let watchId: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      clearTimeout(timer);
    };
    timer = setTimeout(() => {
      stop();
      reject(best !== null ? new InaccuratePositionError(best) : new Error('no position'));
    }, GPS_WAIT_MS);
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        if (accuracy <= GPS_MAX_ACCURACY_M) {
          stop();
          resolve({ lat: latitude, lon: longitude, accuracy });
        } else if (best === null || accuracy < best) {
          best = accuracy;
        }
      },
      (err) => {
        // Nekad åtkomst blir inte bättre av att vänta. Andra fel: fortsätt tills tiden gått.
        if (err.code === err.PERMISSION_DENIED) {
          stop();
          reject(err);
        }
      },
      // maximumAge 0: en sparad position kan vara en grov nätverksposition från tidigare.
      { enableHighAccuracy: true, maximumAge: 0 },
    );
  });
}

/** Enstaka position, bara för att centrera kartan. Ingen noggrannhetsgräns. */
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
