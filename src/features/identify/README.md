# identify — AI "What is that?"

Tap a button, the app sends the current camera frame (JPEG, long side <= 1024 px, cropped to
what the pane shows under `object-fit: cover`) plus context to the Worker's `POST /identify`
(see `proxy/README.md`), which asks Claude (vision) and returns
`{ name, kind, confidence, summary, facts[], usedContext[] }`.

## Modules

- `context.ts` — `buildContext({user, heading, pitch, target, pois, now})`; `selectPois`
  keeps named POIs within +-10 deg of the heading (wraps at 0/360), nearest first, max 8;
  `matchPoi(name, pois)` links an answer back to a POI.
- `identify.ts` — `identifyTarget({proxyUrl, video, pane, context, signal})`. Throws
  `IdentifyError` with `kind`: `no-proxy | capture | network | rate-limited (retryAfterSec) | upstream | aborted`.
- `ui.ts` — `createIdentifyButton(container, {onPress})` (one-time privacy confirmation, flag
  `localStorage['point.identify.consent']`), `createIdentifyCard(container, {getPois, onSetTarget})`.
  CSS is injected once, scoped `.pt-id-*`. The card is `position: fixed` at the bottom; the
  button is inline, so place its container yourself.

## Integration sketch

```ts
import { buildContext, identifyTarget, createIdentifyButton, createIdentifyCard } from './features/identify';

const card = createIdentifyCard(document.body, {
  getPois: () => lastPois,                    // CandidatePoi[] {name, kind?, lat, lon}
  onSetTarget: (p) => setTarget(p.lat, p.lon),
});
let ctl: AbortController | null = null;
const btn = createIdentifyButton(controlsEl, {
  onPress: async () => {
    ctl?.abort(); ctl = new AbortController();
    card.showLoading(); btn.setBusy(true);
    try {
      const context = buildContext({ user, heading, pitch, target, pois: lastPois });
      card.showResult(await identifyTarget({
        proxyUrl: settings.aircraftProxyUrl,   // same worker as aircraft
        video, pane: { width: paneEl.clientWidth, height: paneEl.clientHeight },
        context, signal: ctl.signal,
      }));
    } catch (e) { card.showError(e); } finally { btn.setBusy(false); }
  },
});
```

Settings: reuse the aircraft proxy URL (same worker); the client appends `/identify`. The
worker needs `ANTHROPIC_API_KEY` and `ALLOWED_ORIGINS` (it refuses `/identify` otherwise).
Privacy: frame + location leave the device on every tap — keep the consent prompt.
