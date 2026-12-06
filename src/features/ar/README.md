# AR labels module (`src/features/ar`)

Standalone: only imports `src/geo/math`. Public API via `./index`.

## Integration

```ts
import { createArLayer, createPoiService, checkVisibility } from './features/ar';

const terrain = new Terrain();
const hidden = new Set<string>();
const svc = createPoiService({ elevationAt: (la, lo) => terrain.getElevation(la, lo, 12) });
const layer = createArLayer(videoContainer, { filter: (p) => !hidden.has(p.id) });
layer.setOnSelect((poi) => /* aim map / show sheet */);

// when position changes by > ~1 km (cheap; cached 24 h, max 1 request / 30 s):
let pois = await svc.getPois(lat, lon);
// optional LOS pass for the top N (async, cap 64 samples each):
const res = await checkVisibility({lat, lon, elev: eyeElev},
  pois.map(p => ({id: p.id, lat: p.lat, lon: p.lon, elev: (p.elev ?? 0) + (p.heightAboveGround ?? 0)})),
  (la, lo) => terrain.sample(la, lo, 12));   // sync cached sampler; null = unknown (treated clear)
hidden.clear(); for (const [id, r] of res) if (!r.visible) hidden.add(id);

// every sensor frame (cheap; rendering is rAF-batched):
layer.update({ lat, lon, eyeElev, heading, pitch, roll }, { hfovDeg, width, height }, pois);
```

`heading/pitch/roll` match `CameraPose` in `src/sensors/pose.ts`. `container` should be
`position: relative` and sized like the video. Call `layer.destroy()` to remove it.
