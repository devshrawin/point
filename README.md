# Point

Aim your phone at anything. See it on the map. Point reads GPS, compass heading and tilt, works out where your line of sight meets the ground (or a building), estimates the distance automatically and shows the target on a map with an uncertainty cone. Mobile web PWA, vanilla TypeScript, no backend of its own.

## Features

- **Core point-to-map**: camera view with compass tape and crosshair, live heading/pitch/accuracy chips, and a map with your position, the line of sight and the target.
- **Auto distance**: ray cast against AWS terrain tiles, optionally OSM building footprints (Overpass). Manual-distance mode with a slider is one tap away.
- **Uncertainty cone**: the ray is re-run at bearing ± compass accuracy and pitch ± 0.5 degrees. The readout shows the distance big with the near/far range, e.g. `2.4 km (2.1–2.9)`, then method and elevation.
- **AR POI labels**: peaks and landmarks from OpenStreetMap drawn over the camera, hidden when terrain blocks the view. Tap a label to target or pin it.
- **Sky**: sun and moon paths over the camera, plus sun-based compass calibration and a height-measure tool.
- **Triangulation**: take bearings from two or more spots to fix a target by intersection (with an error ellipse).
- **Pins**: lock targets, navigate to them with an arrow and distance, share a link, export GeoJSON or KML.
- **Aircraft** (optional): live ADS-B traffic as labels and map markers, via a small CORS proxy you deploy yourself.
- **AI identify** (optional, off by default): a "What is that?" button next to the shutter sends the current camera frame plus your location, heading and nearby POIs to your own proxy (`POST /identify`), which asks Anthropic (default model `claude-opus-5-5`, configurable via `IDENTIFY_MODEL`). Requires your proxy with an `ANTHROPIC_API_KEY`; enable it in Settings and confirm the one-time privacy prompt. The answer card can set a matching POI as target.
- **Capture**: shutter button on the camera takes a geotagged snapshot (video, sky, labels, crosshair, info bar) saved as a JPEG with EXIF GPS in an on-device gallery (More > Gallery) with share, download and show-on-map.
- **Horizon**: More > Horizon & sunset shows a 360 degree terrain skyline strip with sun/moon paths, peak names and sunrise/sunset behind ridges. An optional skyline overlay (Settings) draws the ridge line on the camera as a heading calibration aid. Computed on demand only.
- **Helpers**: figure-8 compass calibration banner, one-time first-run hint, short toasts that stay clear of the crosshair.

## Run

```sh
npm i
npm i --prefix proxy   # worker deps, needed for the proxy/identify tests (CI uses `npm ci` in both folders)
npm run dev          # Vite with a self-signed HTTPS cert, listening on the LAN
```

### Dev on a phone over the LAN

1. Put the phone and computer on the same Wi-Fi.
2. Run `npm run dev` and note the `https://<LAN-IP>:5173` address Vite prints under "Network".
3. Open that address on the phone and accept the self-signed certificate warning. HTTPS is required: browsers block camera, geolocation and motion sensors on plain HTTP (except `localhost`).
4. Tap **Start** (this gesture is what lets iOS show the motion-permission prompt).

On a desktop, or when no compass events arrive within 2 s, a debug panel with heading/pitch sliders appears and tapping the map sets your position. `?debug=1` forces it on.

Other scripts:

```sh
npm run build        # type-check + production build into dist/
npm test             # vitest unit tests
npm run e2e          # Playwright against the dev server, fully offline (synthetic tiles)
```

`npm run e2e` uses the `playwright` package and the Chromium found at `/opt/pw-browsers/chromium` (override with `CHROMIUM_PATH`). It never downloads browsers. It also writes 390x844 screenshots (`e2e-*.png`) to the directory in `E2E_SHOT_DIR` (default set in `e2e/run.mjs`), and `E2E_PORT` picks the dev-server port (default 5199).

## How it works

1. **Orientation** (`src/sensors/orientation.ts`, `pose.ts`): iOS uses `webkitCompassHeading`; Android/Chrome uses `deviceorientationabsolute` (or `deviceorientation` with `absolute === true`). Heading and pitch come from the direction of the back camera computed from alpha/beta/gamma (the W3C compass-heading construction), not `360 - alpha`, so they stay valid when the phone is held upright. Heading is low-pass filtered on the circle, pitch linearly. Magnetic north is converted to true north with the World Magnetic Model (`geomagnetism`), plus a user offset.
2. **Terrain** (`src/geo/terrain.ts`): AWS Terrarium elevation tiles, decoded to float arrays, cached (LRU 64 tiles) and bilinearly sampled.
3. **Ray cast** (`src/geo/raycast.ts`): marches along the line of sight with an adaptive step (10 m up to 150 m). Ray height is `eye + d·tan(pitch) − d²/(2R)·(1−k)` with `k = 0.13` (curvature and refraction). The first sample below the terrain is refined by bisection. The eye is placed at DEM ground elevation at your position plus eye height (GPS altitude is not used).
4. **Buildings** (optional, `src/geo/buildings.ts`): OSM footprints via Overpass for the first 2 km along the ray (height from `height`, `building:levels` × 3.2, else 10 m). A building wins if the ray is below its roof where it crosses the footprint.
5. **Uncertainty**: the ray is re-run at bearing ± compass accuracy and pitch ± 0.5°. That gives the near/far distance band and the cone on the map.
6. Estimation is throttled to about 4 Hz, skips negligible input changes and never overlaps runs.

Map tiles come from `tile.openstreetmap.org` (attribution shown, no prefetching). Be considerate of the [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/): for anything beyond personal or demo use, switch to your own tile provider in `src/map/map.ts`.

## Deploy (GitHub Pages)

`.github/workflows/pages.yml` runs `npm ci`, `npm test`, `npm run build` and deploys `dist/` on every push to `main`. In the repo settings set Pages source to "GitHub Actions". `vite.config.ts` sets `base: './'`, so asset paths are relative and the site works under `/<repo>/`. Any static HTTPS host works the same way.

To enable aircraft in a deployed build, set the proxy URL at build time (`VITE_AIRCRAFT_PROXY`, e.g. as a repository variable exposed to the build step) or let users paste it in Settings.

## iPhone usage

Open https://devshrawin.github.io/point/ in Safari (HTTPS is required for camera, location and motion), then Share → **Add to Home Screen**. Launch it from the icon for full-screen use. Tap **Start** and allow Location, Camera and Motion & Orientation. iOS may ask again for Location/Camera on each cold launch of a home-screen app; that is an iOS behaviour. After a new deploy a "New version available" bar appears: tap **Reload**. The app works offline for the shell; maps, terrain and Overpass need a connection (cached tiles are reused).

## Aircraft proxy

Free ADS-B feeds send no CORS headers, so the browser needs a tiny forwarder. See [`proxy/README.md`](proxy/README.md): deploy `proxy/worker.js` as a Cloudflare Worker with `npx wrangler deploy`, then build with `VITE_AIRCRAFT_PROXY=https://<worker>.workers.dev npm run build` or paste the URL under **••• → Settings → Advanced → Helper address (aircraft & AI)**.

To check a deployed Worker, open `https://<worker>.workers.dev/?lat=19.07&lon=72.87&nm=30` in a browser: you should see JSON with an `ac` (or `aircraft`) array. If you set `ALLOWED_ORIGINS` on `proxy/worker.js`, a plain browser visit has no `Origin` header and gets `403`; the paste worker (`proxy/aircraft-paste.js`) still allows it.

## Data sources and attribution

| Data | Source | Terms |
| --- | --- | --- |
| Map tiles | OpenStreetMap (`tile.openstreetmap.org`) | © OpenStreetMap contributors, ODbL; follow the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) and use your own provider beyond demo use |
| Elevation | AWS Terrain Tiles (Mapzen terrarium format) | See the [Terrain Tiles docs](https://registry.opendata.aws/terrain-tiles/) for the underlying sources |
| Buildings, peaks, landmarks | OpenStreetMap via Overpass API | ODbL |
| Aircraft | adsb.lol (ODbL) / adsb.fi (personal, non-commercial, link back to adsb.fi) | Attribution is shown in-app when aircraft are on |

## Known limitations

- **Compass accuracy** is the limit. Phone magnetometers are often off by 5 to 20 degrees; metal, cars and buildings make it worse. Move the phone in a figure-8 when the banner asks, or calibrate on the sun. At 5 km, 5 degrees is about 440 m sideways.
- **Firefox on Android** does not provide absolute orientation, so heading will not work. Use Chrome (Android) or Safari (iOS).
- **iOS landscape** is untested; the app is designed for portrait and asks you to rotate.
- **Safari privacy mode / canvas noise**: Safari's fingerprinting protection can add noise to canvas reads. Terrarium elevation is decoded from tile pixels, so elevations can be slightly off or fail there; disable the protection for this site if distances look wrong.
- Terrain resolution is 20 to 40 m, so cliffs and small features are smoothed; trees and buildings are not in the DEM unless the buildings option is on. Distances are less reliable at shallow angles toward a nearby ridge.
- Needs a network connection for tiles, elevation and Overpass. Failures show as toasts.
- **POI line of sight** only uses cached terrain tiles, so distant POIs behind ridges may still be shown.
- Not verified on real devices in development; sensor code was tested through unit tests of the math and the debug sliders.

## Privacy

All processing happens on your device. The camera stream is never recorded or uploaded, and there is no Point server or analytics. Your location leaves the device only as coordinates inherent to requests to the services above: map and elevation tile numbers, Overpass area queries for nearby buildings and peaks (sent to overpass-api.de, and if that is down to the backup mirrors overpass.kumi.systems and overpass.private.coffee, so those operators also see the query area), and (if aircraft is on) a lat/lon/radius query to your proxy, which forwards it to adsb.lol or adsb.fi. If you enable AI identify, each press additionally sends the camera frame (JPEG, max 1024 px) with your position rounded to about 110 m, the heading and nearby place names with coarse distances to your proxy, which forwards them to Anthropic; nothing is sent unless you press the button and accepted the prompt. If you enable the on-device Gemini mode, your own Google AI key is stored only in this browser's `localStorage` (`point.identify.geminiKey`) and is sent only to `generativelanguage.googleapis.com` (never to a Point server or your proxy). Pins and settings are stored in `localStorage` (keys: `point.settings.v1`, `point.locks.v1`, `point.floors.v1`, `point.floors.active.v1`, `point.hint.v1`, `point.calibrated.v1`, `point.tri.session`, `point.identify.consent`, `point.identify.geminiKey`); photos live in IndexedDB/Cache of this origin, and the service worker caches the app shell plus a bounded set of terrain (300) and map (200) tiles.
