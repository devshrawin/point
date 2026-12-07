# Aircraft overlay (ADS-B)

Standalone module: live aircraft from a browser-callable ADS-B API, dead-reckoned and drawn as AR labels
(DOM) and as a maplibre layer. No backend, no API keys, no dependencies beyond `src/geo/math.ts` and
type-only `maplibre-gl`.

## API research (probed 2026-12-06 with curl from a sandbox, `Origin: https://example.com`)

| Provider | Result | CORS (`Access-Control-Allow-Origin`) |
|---|---|---|
| `https://api.adsb.lol/v2/point/40.64/-73.78/25` | 200, readsb JSON (`ac[]`, `now` ms). Also `/v2/lat/{lat}/lon/{lon}/dist/{nm}` works (200). Headers `x-ratelimit-limit: 500, 500;w=86400` (500 req/day per IP seen). | **Header NOT seen** in sandbox responses (also absent on the 405 for OPTIONS). The sandbox egress proxy may alter headers, so this is unverified in a real browser. Verify on a device; see "CORS caveat". |
| `https://api.airplanes.live/v2/point/...` | **403** `{"error": "Please visit https://airplanes.live/api-plans"}` (Cloudflare). The free anonymous API appears to be gone or restricted to plans/keys. | n/a |
| `https://opensky-network.org/api/states/all?lamin..` | Connection reset by the sandbox proxy, so not testable here. Docs (https://openskynetwork.github.io/opensky-api/rest.html): anonymous access allowed with 400 credits/day and 10 s resolution; accounts created since 2025-03 must use OAuth2 client-credentials (a keyed flow, unsuitable for a no-backend app). 429 + `Retry-After` when exhausted. | not verified |

Fixtures: `fixtures/adsblol.json` is a trimmed real adsb.lol response (3 real ground records near JFK) plus one
hand-written airborne record and one position-less record (the capture happened to contain only grounded
traffic). `fixtures/airplaneslive.json` is a copy (same readsb schema, the live API returned 403).
`fixtures/opensky.json` is hand-written from the OpenSky docs' state-vector layout, not captured.

### Choice
- Primary: **adsb.lol** (free, no key, open data, ODbL).
- Fallbacks (in order): airplanes.live (readsb schema; currently 403 so it will just back off), OpenSky anonymous.
- Providers are tried in order on every poll; one that fails is skipped for an exponentially growing time, so primary
  recovers automatically.

### CORS caveat
I could not confirm a CORS header for any provider from the sandbox. Requests are made as "simple" GETs (no custom
headers, so no preflight). If adsb.lol does not send `Access-Control-Allow-Origin` to browsers, the data will be
blocked and the module will fail over (and eventually error). Test in a real browser first. If it fails, options are a
tiny CORS-proxy (violates "no backend") or the host's own program-level proxy; nothing else in this module changes.

## Terms / attribution
- adsb.lol: data is ODbL-licensed; show "Aircraft data: adsb.lol (ODbL)" with a link to https://adsb.lol, and be gentle
  with request volume (the module polls every >= 10 s and only while the page is visible).
- OpenSky: if used, cite "The OpenSky Network, https://opensky-network.org" (their terms require attribution and non-commercial/research use unless otherwise agreed).
- airplanes.live: requires a plan/keys now; do not rely on it.

## Files
- `types.ts` Aircraft, Observer, Pose, CameraInfo.
- `sources.ts` provider adapters (`parseReadsb`, `parseOpenSky`), `createAircraftSource` (injectable fetch, >=10 s spacing,
  exponential backoff 10 s..5 min, `Retry-After`, failover).
- `extrapolate.ts` `extrapolate()` dead reckoning (age capped at 30 s) and `Extrapolator` (2 s blend of correction jumps).
- `geometry.ts` `observe()` (ground dist, slant, azimuth, curvature+refraction-corrected elevation), `project()` pinhole,
  `edgeAnchor()`.
- `aircraftLayer.ts` DOM labels (`.pt-air-*` CSS, injected once), detail card, edge arrows for nearest 3 off-screen.
- `mapLayer.ts` maplibre GeoJSON source + rotated symbol layer.
- `controller.ts` polling around the observer; pauses when `document.hidden`.

## Integration
```ts
import { createAircraftController, createAircraftLayer, addAircraftLayer } from './features/aircraft';

const layer = createAircraftLayer(cameraContainer);     // container should be position:relative
const ctl = createAircraftController({ getObserver: () => ({ lat, lon, eyeElev }) }); // radiusKm default 40
ctl.onUpdate((u) => { layer.setData(u.aircraft); mapAir?.update(u.aircraft); });
layer.setOnSelect((a) => { /* a is null on deselect */ });
ctl.start();
// every frame / sensor update (the layer extrapolates internally):
layer.setObserver({ lat, lon, eyeElev });
layer.update({ heading, pitch, roll }, { hfovDeg, width, height });
// map (after 'load'):
const mapAir = addAircraftLayer(map, (id) => {});
```
Conventions: heading = compass degrees clockwise from north of the camera axis (true or magnetic, must match
the azimuth frame, which is true north); pitch positive up; roll positive = device rotated clockwise. Altitudes are
MSL, so pass `eyeElev` as MSL too. Label arrow assumes roughly heading-up screen orientation. Remember to show the
attribution text, call `ctl.stop()` and `layer.destroy()` on teardown. Tests run in node; DOM and map code are
type-checked only (not unit-tested). Run: `npx vitest run src/features/aircraft`.

## Count and altitude datum
- `controller.count` (getter) is the number of airborne aircraft in the latest poll (0 before the first); `controller.onCount(cb)`
  fires with it after every successful poll (returns unsubscribe). UI wires the "N aircraft nearby" toggle subtitle to it.
- `alt_geom` (and OpenSky `geo_altitude`) are WGS84-ellipsoidal; parsers flag them `altEllipsoidal`. The controller lazy-loads
  `src/sensors/geoid.ts` (36 KB chunk, prefetched on `start()`), subtracts the undulation N (cached per 0.5 degree cell,
  `msl.ts`) and clears the flag, so `Aircraft.altM` handed to listeners is MSL like the observer's eye elevation. Barometric-only
  altitudes are left as is. If the chunk cannot load, uncorrected data is delivered. Aircraft with `onGround` are never drawn.

## Helper address and errors
- `normalizeHelperUrl()` (used by `proxyProvider` and identify's `identifyUrl`): trims/removes spaces, adds a missing `https://`,
  upgrades `http://` to `https://` (mixed content) except localhost/LAN, drops `?query`/`#hash`/trailing slashes.
- A failed poll rethrows the error of the highest-priority provider (the user's helper first), so the UI can tell
  "HTTP 429 (rate limited)" / "Timed out" / "Not aircraft data (the reply was not JSON)" from a network TypeError.
- `"ac": null` is an empty sky. Aircraft with a fix older than 90 s (`STALE_S`) are dropped by `Extrapolator.get`.

## Known limitations
- Altitude datum: barometric altitude (fallback when `alt_geom` is missing) is pressure altitude, not true MSL (no QNH available).
- Timestamps: `lastSeenTs` is computed from the client's receive clock minus the reported age
  (`seen_pos`/`seen`, or OpenSky `time - time_position`); server clocks are never compared with the device clock.
