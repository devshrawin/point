# features/horizon

360 degree terrain skyline from the user's position, plus sunset/sunrise "behind the ridge" and a
camera-overlay calibration aid. Imports `../../geo/{math,terrain}`, `../sky` (path/astro) and the `Poi`
type from `../ar/pois`. All exports via `index.ts`. Azimuth = degrees clockwise from TRUE north.

## API
- `computeHorizon({lat, lon, eyeElev, terrain | sampler, sourceId?, azStepDeg=1, maxDist=60000, onProgress?, signal?, batch?, noCache?})`
  -> `HorizonProfile {lat, lon, eyeElev, azStepDeg, count, angles: Float32Array (deg), dists: Float32Array (m), maxDist, missing}`.
  `eyeElev` is ABSOLUTE (DEM ground + eye height, as in the ray cast). Prefetches the needed tiles up front (`horizonTiles`, concurrency 6, progress 0..0.9), then marches
  synchronously on great-circle positions with 30 m steps growing to 300 m, capped at 3 DEM pixels (`marchStep`)
  (`stepAt`), elevation angle = atan2(h - eye - curvatureDrop(d), d) (k = 0.13 refraction from geo/math), max per azimuth.
  Zoom by distance 13 (<5 km) / 12 (<20 km) / 11. Yields to the event loop every `batch` (12) azimuths;
  rejects with an `AbortError` when `signal` aborts. Results cached in memory (6 entries) by
  lat/lon rounded to 0.001 deg (~100 m), eyeElev rounded to 1 m, azStep, maxDist and terrain/sampler id; profiles with missing > 2% are not cached; `clearHorizonCache()`.
- `ElevationSampler = (lat, lon, zoom) => number|null` (sync); `terrainSampler(terrain)` reads loaded tiles
  (failed tiles -> null, counted in `missing`). Rays with no data fall back to the geometric dip.
- query: `horizonAlt(h, az)` (linear, wraps), `makeHorizonAlt(h)` (callback for sky), `horizonDist`,
  `isBelowHorizon(h, az, alt)`, `peakOnHorizon(h, az, pois, tolM=300)`, `skylinePeaks(h, pois)`,
  `terrainSunset(h, date)` / `terrainSunrise(h, date)`, `sunsetText(s)` -> "Sun sets behind ridge at 18:42 (12 min early)",
  `sunriseText`. Times are formatted in the device's local time zone.
- `createHorizonStrip(container)` -> `{update(h, heading, {sunPath?, moonPath?, pois?, date?, text?, spanDeg?}), destroy}`.
  Canvas `.pt-hz-canvas` (height 96 px, width 100% of container) + caption `.pt-hz-text`. Default shows heading +-90 deg;
  `spanDeg: 360` shows the full circle. Pass `date` to get the sunset caption automatically (cached per hour), or `text`.
  Pass `sunPath(date, lat, lon)` / `moonPath(...)` from `../sky`. Styles `#pt-hz-style`, all classes `.pt-hz-`.
- `createHorizonOverlay(container)` -> `{update(pose, camera, h), setVisible, destroy}`; canvas `.pt-hz-overlay`
  (absolute, inset 0, pointer-events none, z-index 2). `pose` = {heading, pitch, roll} (roll: right edge up = +, same
  as sensors/pose.ts), `camera` = {hfovDeg, width, height} in CSS px. Exports `makeScreenProjector`, `skylineScreenPath`.

## Integration notes
1. On fix (or when moved > ~100 m), `computeHorizon({lat, lon, eyeElev: groundElev + 1.6, terrain, onProgress, signal})`;
   abort the previous run first. Give the terrain room for ~160 tiles (app uses maxBytes 20 MB; tiles are Int16, 128 KB each). First run fetches ~130 tiles at z11-13.
2. Feed `makeHorizonAlt(h)` to anything taking a `horizonAlt(az)` callback (sky `visibleSunset`, `sunTerrainEvents`).
3. Overlay: pass the pose AFTER heading offset; strip: pass the corrected heading.
4. Ground-level eye height should be the DEM elevation at your position + height, otherwise nearby slopes look wrong.
5. Accuracy: DEM is 20-40 m, no trees/buildings; ridges within ~100 m can be off. Sun uses upper limb (sky module).

## Future: `estimateHeadingOffset` (not implemented)
Planned `estimateHeadingOffset(userDragDx, camera, pose) -> offsetDeg`: the user drags the drawn skyline horizontally
until it lies on the real ridge; the drag in px is converted to degrees with `atan(dx / f) ` (f = width/2/tan(hfov/2)),
adjusted for pitch/roll (use `makeScreenProjector` inverse at the screen centre row), and the result is added to the
heading offset (positive = skyline must move right = true heading is smaller... define sign as `corrected = raw + offset`
as in sky calibration). Could be refined automatically by correlating the camera edge image with the skyline.
