# features/sky

Dependency-free sun/moon ephemeris, sun path, calibration, height measurement, a canvas sky
overlay and two small UI widgets. Imports only `../../geo/math` and the `CameraPose` type from
`../../sensors/pose`. Everything is re-exported from `index.ts`.

Conventions: azimuth = degrees clockwise from TRUE north; altitude = degrees (apparent, i.e. with
refraction, unless named `geometricAltitude`). Offsets are additive: `corrected = raw + offset`.
"Day" = local mean solar day (solar midnight to solar midnight) containing the given date, so it
works at any longitude regardless of UTC date.

## Modules
- `astro.ts` `sunPosition/moonPosition(date, lat, lon)`, `sunTimes` (sunrise, sunset, solar noon,
  civil/nautical/astro twilight, golden hour, polar flag), `moonTimes`, `moonIllumination`
  (fraction, phase 0..1, phaseName, waxing), `sunCoords/moonCoords`, `refraction`.
- `path.ts` `sunPath/moonPath` (10 min), `sunAtBearing`, `sunTerrainEvents`, `visibleSunset(date,lat,lon,horizonAlt)`,
  `visibleSunrise`. `horizonAlt(az)` is a terrain horizon callback (deg); upper limb is used.
- `calibrate.ts` `calibrateOnSun`, `calibrateOnSunAt`, `calibrateOnKnownPoint`, `SUN_SAFETY_WARNING`.
- `height.ts` `heightFromAngles`, `distanceFromAngularSize`, `distanceFromPitches`, `createHeightSession`
  (pure reducer `reduceHeight` + callbacks).
- `project.ts` own pinhole projection (`project`, `makeProjector`); roll: right edge up = +.
- `skyLayer.ts` `createSkyLayer(container).update(pose, camera, date)`; canvas `.pt-sky-canvas`
  (absolute, inset 0, pointer-events none). `camera.width/height` are CSS px of the viewport.
  Also `setVisible`, `destroy`.
- `ui.ts` `createHeightPanel(container, {getPose, getDistance})`,
  `createSunCalibrateButton(container, {getPose, onOffset, onPitchOffset?, now?})`.

## Integration notes
- Call `layer.update(pose, camera, new Date())` every frame; the day path is cached per solar day and
  ~0.01 deg of position. Pass the pose AFTER applying heading/pitch offsets. Keep the layer above the
  `<video>` and below HUD controls (z-index 2); the container must be `position: relative/absolute`.
- `getPose()` for the sun button must return the RAW (uncorrected) heading/pitch plus lat/lon; store the
  `onOffset` result and add it to the heading everywhere (and `onPitchOffset` to pitch if used).
  Altitude used for calibration is apparent (refracted), matching what the camera sees.
- Height: `getDistance()` is horizontal ground distance in metres (null disables start); pitch is the
  camera pitch (use the same corrected pitch as the AR view). Beyond 1 km a spherical + refraction
  (k = 0.13) model is used.
- SAFETY: any UI that triggers sun calibration must show `SUN_SAFETY_WARNING` (the button does). Never
  instruct the user to look at the sun; use the screen glow / phone shadow.
- Styles are injected once (`#pt-sky-style`, `#pt-sky-style-ui`); all classes use the `pt-sky-` prefix.
- Accuracy (vs Meeus worked examples): sun < 0.001 deg RA/dec, moon < 0.02 deg RA/dec (series truncation
  and nutation/delta-T ignored). Sunrise/sunset within ~1 min of NOAA/timeanddate values.
