# Lunchslumpen – brief

Liten PWA som slumpar fram var man ska äta lunch. Byggd för Jesper själv till att börja med; kan få delad backend senare om kollegorna gillar den.

## Vad den gör

1. Hämtar sökplatsen och frågar Google Places API (New) efter restauranger inom vald radie (standard 1000 m). Listan cachas, se Stack.
   - **Sökplats** (`settings.searchLocation`): `null` = GPS (standard). En plats vald på kartan sparas tills man trycker "Använd min position", och används då för allt: Places-sökningen, radien, cachen, vädret och avståndet som visas. Appen frågar inte efter GPS alls när en plats är vald. Vägbeskrivningen påverkas inte. Platsraden på startskärmen visar "Din position" eller "Vald plats" och "· inom X m", och "Byt" öppnar kartan. I filterarket under "Sök från" finns "Välj på karta" och, när en plats är vald, "Använd min position".
   - **Karta** (`src/MapPicker.tsx`): helskärm med Leaflet/react-leaflet och OSM-kartbilder (`tile.openstreetmap.org`, "© OpenStreetMap contributors"). Laddas med `React.lazy` så Leaflet bara hämtas när kartan öppnas. Centreras på vald plats, annars GPS, annars Stockholm (59.334, 18.063). Nålen dras eller flyttas med tryck; radien ritas som cirkel. "Använd den här platsen" sparar och stänger, "Avbryt" stänger. Markörikonerna importeras som moduler (Leaflets standardsökväg fungerar inte i Vite). Byte av sökplats återställer ett visat förslag, precis som byte av radie.
2. Slumpar fram en restaurang ("Slumpa!"). Resultatskärmen ("Dagens lunch") visar ett biljettkort med kök, "Serverar lunch" (om `servesLunch === true`), namn, avstånd och ungefärlig gångtid (avstånd / 80 m per minut, `WALK_M_PER_MIN`), "Öppet till HH:MM" och ert snitt om det finns, samt Vägbeskrivning och Hemsida. "Öppet till" räknas med `closingTime` i `src/filters.ts` från samma sammanslagna perioder som öppetfiltret; dygnet runt visas som "Öppet dygnet runt" och utan öppettider visas ingen rad. "Vi går hit!" låser valet och registrerar ett besök; "Slumpa om" tar en annan ur samma lista utan att registrera något. Tillbaka-knappen går till startskärmen utan att registrera något.
3. Efter "Vi går hit" visas betygskortet ("Hur var lunchen på") med namn, när, avstånd, vägbeskrivning och hemsida. Ett tryck på 1–5 sparar betyget direkt. "Vi gick aldrig dit" stänger utan betyg, och "Ångra" tar bort besöket (och vilan) helt.
4. Filter tillämpas vid varje slumpning ("Var ska vi käka?" och "Slumpa om") med aktuell tid, i ordningen kök → öppet → lunch → vila/bannad. Själva cachen filtreras inte. Blir listan tom säger meddelandet vilket steg som tömde den.
   - **Undvik** (`settings.avoidCuisines`): knappar för Pizza, Hamburgare, Asiatiskt, Indiskt, Mellanöstern/kebab, Italienskt, Mexikanskt. Grupperna mappas mot Google-typer i `CUISINE_GROUPS` i `src/filters.ts`. Huvudtypen (`primaryType`) avgör om den hör till en grupp; annars avgör övriga `types`. Ställen utan känd köktyp släpps alltid igenom.
   - **Öppet:** räknas lokalt från `regularOpeningHours.periods` i Europe/Stockholm (inte `openNow`, som blir inaktuellt i cachen). Stängt nu eller stänger inom 45 min (`CLOSING_MARGIN_MIN`) → utesluten. Hanterar över midnatt, sammanhängande perioder och dygnet runt (period utan `close`). Utan öppettider → släpps igenom.
   - **Lunch:** bara `servesLunch === false` utesluts.
   - **Nära vid dåligt väder** (`settings.badWeatherNearby`, toggle i filterarket, av som standard): vädret hämtas från Open-Meteo (`current=weather_code,wind_speed_10m,temperature_2m`, `wind_speed_unit=ms`, ingen nyckel) för sökplatsen, bara när inställningen är på. Cachas i minnet i 15 min för platser inom 1 km (`src/weather.ts`). Dåligt = weather_code 61–67, 71–77, 80–82, 85–86, 95–99 (inte duggregn 51–57), vind > 10 m/s eller under −10 °C. Då slumpas, efter alla andra filter inklusive vila/bannad, bara bland de 5 närmaste (`BAD_WEATHER_NEAREST`), och resultatskärmen visar en senapsgul banner, t.ex. "Snöar ute – vi valde något nära." `badWeatherReason` returnerar en typ (`thunder`, `snow`, `rain`, `wind`, `cold`) som UI:t gör text och ikon av. Gäller även "Slumpa om". Fallerar väderanropet slumpas som vanligt utan fel.
5. "Rensa all data" längst ned i filterarket (två tryck inom 3 s) tömmer alla localStorage-nycklar och nollställer state, inklusive vald sökplats.

## UI

- Endast ljust tema (`color-scheme: light`). Färger som CSS-variabler i `src/index.css`: bakgrund #FFF4E6, kort #FFFFFF, text/konturer #2A1C12, dämpad #6B5646, accent #C8412A (vit text), senap #F5B73B (mörk text), mjuk yta #F6E2CC. `theme-color` och manifestets färger är #FFF4E6.
- Typsnitt från Google Fonts (`<link>` i `index.html`): Fredoka för rubriker och knappar, Nunito för brödtext. Utan nät faller de tillbaka på systemtypsnitt.
- 2 px konturer, rundade hörn, hårda förskjutna skuggor, knappar som sjunker ned på `:active`. Ikoner är inline-SVG (`Icon` i `src/App.tsx`), inga emoji. Tryckytor minst 44 px.
- **Startskärm:** logga och filterknapp (bricka med antal aktiva Undvik-filter), platsrad, "Var ska vi käka?" med rund "Slumpa!"-knapp och laddningstexter under. Under den "X ställen i närheten · Y vilar" från senaste slumpningen (bara i minnet, nollställs vid byte av radie eller sökplats), felkort ovanför knappen, raden "Undviker" och kortet "Senaste luncherna" (3 senaste med snittbetyg) där "Historik →" fäller ut hela historiken.
- **Filterark:** glider upp nedifrån via filterknappen; stängs med kryss, "Klar" eller tryck utanför. Innehåller Undvik-chips, radie och vila som segmentkontroller, "Nära vid dåligt väder" som toggle, "Sök från" och "Rensa all data". Inställningar sparas direkt.

## Regler (ändra inte utan att fråga)

- **Vila:** besökt restaurang kan inte slumpas igen förrän `restDays` (standard 30) dagar gått sedan senaste besök. Bara "Vi går hit" startar vilan, inte "Slumpa om".
- **Bannad:** snittbetyg ≤ `banThreshold` (standard 2) → utesluten i `banDays` (standard 180) dagar räknat från senaste betyget. Därefter valbar igen. Gäller både bannad och vila visar historiken "bannad".
- Konstanterna ligger i `defaultSettings` i `src/storage.ts`. Radie, vila, Undvik och "Nära vid dåligt väder" kan ändras i UI:t.

## Stack

- React 19 + Vite + TypeScript, `vite-plugin-pwa`. Leaflet + react-leaflet för kartan.
- Ingen backend. All data i `localStorage`:
  - `lunchslumpen` – state (betyg, besök, väntande val, inställningar).
  - `lunchslumpen.known` – restaurangnamn så historiken funkar offline.
  - `lunchslumpen.cache` – lyckade hämtningar för upp till 5 platser: `{ version, entries: [{ lat, lon, radius, fetchedAt, restaurants }] }`, nyast först.
- **Google Places:** `POST places:searchNearby` med `includedTypes: ["restaurant"]`, `excludedPrimaryTypes: ["hotel", "lodging"]` (annars kommer hotell med restaurang med), `maxResultCount: 20`, `languageCode: "sv"`, `rankPreference: "POPULARITY"` och en fältmask (id, displayName, location, primaryTypeDisplayName, websiteUri, businessStatus, primaryType, types, regularOpeningHours, servesLunch). `servesLunch` gör att anropen debiteras som Enterprise + Atmosphere; det finns ett dagstak på 200 anrop i Google Cloud. Ett anrop ger högst 20 träffar och saknar paginering, så radien täcks av sju cirklar som körs parallellt: en i mitten och sex i en hexagon på avståndet `radius * 0.6`, var och en med radien `radius * 0.45`. Resultaten slås ihop och dubbletter tas bort på id. Bara `OPERATIONAL` inom `radius` från sökplatsen tas med. Varje anrop har 10 s timeout; fallerar några men minst ett lyckas används det som kom tillbaka.
- **Mappning:** `id` = place id, `name` = `displayName.text`, `cuisine` = `primaryTypeDisplayName.text`, `website` = `websiteUri`, `primaryType`, `types`, `periods` = `regularOpeningHours.periods` (bara open/close sparas), `servesLunch`. Vägbeskrivningen länkar till Google Maps med koordinater och `destination_place_id`.
- **API-nyckel:** `VITE_GOOGLE_PLACES_KEY`, läses vid bygget via `import.meta.env` och hamnar därmed i den publicerade JS-filen. Skyddet är nyckelns begränsningar i Google Cloud (HTTP-referrer `baronstinky.github.io`, bara Places API (New)). Lokalt ligger den i `.env.local` (gitignorerad, mall i `.env.example`). Saknas nyckeln visar appen ett tydligt fel.
- **Cache:** en lista är användbar om cachen har rätt `version` (`CACHE_VERSION` i `src/storage.ts`, höjs när källan, formatet eller filtret ändras) och listan hämtades inom 300 m från nuvarande sökplats med samma radie. Finns flera används den närmaste. Är den dessutom yngre än 7 dagar används den direkt utan API-anrop. Annars hämtas från Google Places och ett lyckat, icke-tomt svar sparas; det ersätter listor för samma område (inom 300 m, samma radie), och blir det fler än 5 (`MAX_CACHE_ENTRIES`) tas den äldsta bort. Är localStorage fullt släpps de äldsta tills det får plats. Fallerar hämtningen används en användbar cache oavsett ålder, med texten "Använder sparad lista från <datum>". Felmeddelandet "Kunde inte hämta restauranger" visas bara om hämtningen fallerar och ingen användbar cache finns. Gränserna är `CACHE_MAX_AGE_MS` och `CACHE_MAX_DISTANCE_M` i `src/App.tsx`. Eftersom en cache kan vara hämtad upp till 300 m bort filtreras listan om till `radius` från nuvarande sökpunkt innan slumpningen (själva cachen ändras inte). Service workern cachar inga API-svar.
- **Position (bara när ingen sökplats är vald):** `watchPosition` med `enableHighAccuracy: true` och `maximumAge: 0` i upp till 10 s (`GPS_WAIT_MS`). Den första positionen med `accuracy` ≤ 150 m (`GPS_MAX_ACCURACY_M`) används och bevakningen avbryts direkt. Under väntan visas "Söker din position…". Kommer bara grövre positioner slumpas inget; startskärmen visar "Vi hittar inte din position exakt (±X m)." (bästa noggrannheten som sågs) med "Försök igen" och "Välj på karta", och raden "Tips: tillåt exakt plats för sidan i webbläsaren." Kommer ingen position alls, eller nekas platsåtkomst (avbryter direkt), visas "Kunde inte hämta din position…". En lista från en position sämre än 150 m sparas aldrig i cachen. Med vald sökplats görs inga av dessa kontroller. Kartans centrering använder en enkel `getCurrentPosition` utan noggrannhetsgräns. Byter man radie medan ett förslag visas återgår appen till startläget, så att "Slumpa om" inte fortsätter i en lista med fel radie.
- Deploy: GitHub Pages via `.github/workflows/deploy.yml` vid push till main, `base: '/lunchslumpen/'` i `vite.config.ts`. Alla asset-sökvägar är relativa. Nyckeln kommer från repo-secreten `VITE_GOOGLE_PLACES_KEY`; saknas den stoppas bygget innan något deployas. Bygget kräver Node ≥ 20.19 (CI kör Node 22).

## Filer

- `src/App.tsx` – allt UI och flödet, inklusive cachelogiken.
- `src/picker.ts` – urvalslogik: vila, bannad, slumpning, avstånd.
- `src/filters.ts` – köksgrupper, öppettider (Europe/Stockholm), stängningstid och lunchfilter.
- `src/index.css` – all stil.
- `src/MapPicker.tsx` – kartan för att välja sökplats (lazy-loadad).
- `src/weather.ts` – Open-Meteo-klient och bedömning av dåligt väder.
- `src/places.ts` – Google Places-klient: rutnät av cirklar, sammanslagning, filtrering, mappning till `Restaurant`.
- `src/storage.ts` – typer, defaults, load/save för state och cache, rensa all data.
- `src/vite-env.d.ts` – typ för `VITE_GOOGLE_PLACES_KEY`.

## Arbetsregler

- Håll det litet. Lägg inte till backend, inloggning, state-bibliotek, UI-ramverk eller nya beroenden utan att fråga.
- Ändra inte, och återaktivera inte, beteende som medvetet tagits bort eller stängts av utan att fråga först.
- Leverera hela filer, inte diffar.
- Svenska i UI och i den här filen. Kod och identifierare på engelska.
- `npm run build` ska gå rent (tsc + vite) innan commit.
- Checka aldrig in API-nyckeln.

## Möjliga nästa steg (inte beslutade)

- .NET minimal API + SQLite så betyg och vila delas mellan kollegor.
