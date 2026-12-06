# Capture

Geotagged snapshot of what you are pointing at: video frame + sky + labels + crosshair + info bar, JPEG with EXIF GPS, stored in IndexedDB.

## Host integration

```ts
import { createCaptureButton, createGallerySheet, getGallery, takeCapture } from '../features/capture';

const gallery = getGallery();
const sheet = createGallerySheet(document.body, { gallery, onShowOnMap: (meta) => map.flyTo(meta.target!) });
createCaptureButton(cameraPane, {
  style: { right: '16px', bottom: '140px' },
  onCapture: async () => {
    await takeCapture({
      video,                       // the <video> element (object-fit: cover)
      layers: { skyCanvas, labels },
      info,                        // see below
    });
  },
});
// open gallery from a menu: sheet.open()
```

The host must provide at capture time:

- `video`: the camera `<video>`. Pane size defaults to its `clientWidth/Height`; pass `width`/`height` to `takeCapture`/`captureFrame` if the pane differs.
- `layers.skyCanvas`: the sky layer canvas (drawn stretched over the pane), optional.
- `layers.labels`: `{x, y, text, sub?, kind}[]` in pane CSS pixels (x,y = top-left of each label as laid out in the DOM, e.g. from `getBoundingClientRect` relative to the pane). Labels are re-rendered, not rasterized from DOM. Skip labels outside the pane.
- `info`: `{ me:{lat,lon,altM?}, target?:{lat,lon,distanceM,nearM?,farM?,method,elevationM?}, heading (true), pitch, time (ms) }`.

Notes: EXIF holds the user's position (GPS lat/lon/alt, GPSImgDirection true heading), DateTimeOriginal, ImageDescription with the target lat/lon and distance, Software "Point". Max 100 shots (oldest evicted). Camera frames from a tainted/blank video produce a black background. `exif.ts`/`gallery.ts` core logic is DOM-free and unit-tested.
