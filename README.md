# Point

Point your phone at something far away. Point reads GPS, compass heading and tilt, works out where the line of sight meets the ground (or a building), estimates the distance automatically and shows the target on a map with an uncertainty cone. Phone PWA, no backend.

## Run

```sh
npm i
npm run dev          # Vite with a self-signed HTTPS cert, listening on the LAN
```

Open `https://<LAN-IP>:5173` on your phone and accept the certificate warning. HTTPS is required: browsers block camera, geolocation and motion sensors on plain HTTP (except `localhost`).

Tap **Start** (this gesture is what lets iOS show the motion-permission prompt). On a desktop, or when no compass events arrive within 2 s, a debug panel with heading/pitch sliders appears and tapping the map sets your position. `?debug=1` forces it on.

Other scripts:

```sh
npm run build        # type-check + production build into dist/
npm test             # vitest unit tests
npm run e2e          # Playwright against the dev server, fully offline (synthetic tiles)
```

`npm run e2e` uses the `playwright` package and the Chromium found at `/opt/pw-browsers/chromium` (override with `CHROMIUM_PATH`). It never downloads browsers.

## How it works

1. **Orientation** (`src/sensors/orientation.ts`, `pose.ts`): iOS uses `webkitCompassHeading`; Android/Chrome uses `deviceorientationabsolute` (or `deviceorientation` with `absolute === true`). Heading and pitch come from the direction of the back camera computed from alpha/beta/gamma (the W3C compass-heading construction), not `360 - alpha`, so they stay valid when the phone is held upright. Heading is low-pass filtered on the circle, pitch linearly. Magnetic north is converted to true north with the World Magnetic Model (`geomagnetism`), plus a user offset.
2. **Terrain** (`src/geo/terrain.ts`): AWS Terrarium elevation tiles, decoded to float arrays, cached (LRU 64 tiles) and bilinearly sampled.
3. **Ray cast** (`src/geo/raycast.ts`): marches along the line of sight with an adaptive step (10 m up to 150 m). Ray height is `eye + d·tan(pitch) − d²/(2R)·(1−k)` with `k = 0.13` (curvature and refraction). The first sample below the terrain is refined by bisection. The eye is placed at DEM ground elevation at your position plus eye height (GPS altitude is not used).
4. **Buildings** (optional, `src/geo/buildings.ts`): OSM footprints via Overpass for the first 2 km along the ray (height from `height`, `building:levels` × 3.2, else 10 m). A building wins if the ray is below its roof where it crosses the footprint.
5. **Uncertainty**: the ray is re-run at bearing ± compass accuracy and pitch ± 0.5°. That gives the near/far distance band and the cone on the map.
6. Estimation is throttled to about 4 Hz, skips negligible input changes and never overlaps runs.

Map tiles come from `tile.openstreetmap.org` (attribution shown, no prefetching). Be considerate of the [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/): for anything beyond personal or demo use, switch to your own tile provider in `src/map/map.ts`.

## Limitations

- **Compass accuracy** is the limit. Phone magnetometers are often off by 5 to 20 degrees; metal, cars and buildings make it worse. Wave the phone in a figure-8 when the banner asks. The heading offset in Settings corrects a constant error. At 5 km, 5 degrees is about 440 m sideways.
- **Firefox** does not provide absolute orientation, so heading will not work. Use Safari (iOS) or Chrome (Android).
- On Android, the absolute alpha is relative to magnetic north on most devices but this is not guaranteed; the declination toggle in Settings applies to both platforms.
- Portrait only; landscape is not handled.
- Terrain resolution is 20 to 40 m, so cliffs and small features are smoothed; trees and buildings are not in the DEM unless the buildings option is on. Distances are less reliable when you stand in a valley and look at a nearby ridge at a shallow angle.
- Needs a network connection for tiles, elevation and Overpass. Failures show as toasts.
- "Calibrate on sun" is a TODO (button present, disabled).
- Not verified on real devices in development; sensor code was tested only through unit tests of the math and the debug sliders.

## Deploy

`.github/workflows/pages.yml` builds and deploys `dist/` to GitHub Pages on every push to `main` (enable Pages with source "GitHub Actions" in the repo settings). The build uses relative asset paths (`base: './'`), so it works under `/<repo>/`. Any static host with HTTPS works the same way.
