# Triangulate feature module

Standalone, dependency-free (besides `src/geo/math`) module for locating a distant target by
sighting it from two or more places, plus navigation and sharing helpers.

## Files
- `intersect.ts` – `intersectBearings(a, b)` (spherical great-circle intersection, error ellipse by
  sigma propagation), `intersectMany(sightings)` (weighted least squares in a re-centred local
  tangent plane, with residuals), `ellipseRing`.
- `session.ts` – `createSession()` state machine `idle -> aim1 -> moving -> result`, persisted at
  localStorage key `point.tri.session`. `subscribe(cb)` gets a `Snapshot` on every change
  (live baseline, predicted crossing angle, `ready`, result, warning). `stepText(snapshot)`.
- `nav.ts` – `navInfo(user, heading, pin)`, `formatDistance`, `formatBearing`, `cardinal`, `formatEta`.
- `share.ts` – `#p=lat,lon[,name]` / `#s=lat,lon,bearing,dist` encode/decode, `shareTarget`,
  `pinsToGeoJSON`, `pinsToKML` (accept `LockedPin[]`).
- `ui.ts` – `createTriangulatePanel(container, deps)` bottom sheet (CSS prefix `.pt-tri-`, injected
  once) and `createNavArrow(container)`.

## Integration
```ts
import { createTriangulatePanel, createNavArrow, navInfo, decodeShare } from './features/triangulate';

const panel = createTriangulatePanel(document.body, {
  getPose: () => ({ lat, lon, accuracy, heading /* true north */, pitch }),
  onSavePin: (p) => { /* push a LockedPin with method 'manual'; distance/bearing provided */ },
  onShowOnMap: (fc) => { /* add as a maplibre geojson source: LineString rays, Point fix, Polygon ellipse
                           (properties.kind = 'ray' | 'fix' | 'ellipse') */ },
});
panel.session.start({ expectedDistance: 3000 }); // optional; or the panel's Start button
panel.open();

const arrow = createNavArrow(container);
arrow.update(navInfo(user, heading, pin));       // call on each pose tick

const shared = decodeShare(location.hash);       // {kind:'point'|'sighting', ...} or null
```

Notes
- `heading` must be a true (declination-corrected) bearing, same as the rest of the app.
- The session needs an `expectedDistance` (default 2 km) to recommend a baseline (>= 5%) and predict
  the crossing angle (recommended >= 20 deg). Pass the single-sighting raycast distance if known.
- Two sightings use `intersectBearings`; three or more use `intersectMany`. A sighting that yields no
  valid fix (parallel/behind/>200 km) is rejected with a warning and not stored.
- Sighting sigma = sqrt(headingSigma^2 + atan(gpsAccuracy / expectedDistance)^2); heading sigma
  defaults to 3 deg (`headingSigmaDeg` in the pose overrides).
- The UI uses `document`; all other modules are pure and node-testable.
