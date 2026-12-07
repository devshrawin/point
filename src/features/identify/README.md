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
Privacy: the camera frame itself (JPEG) and a coarse location leave the device on every tap; keep the consent prompt.
Consent is stored per provider (`point.identify.consent` = `1:claude` | `1:gemini` | `1:gemini-key`) and re-asked when the
provider changes (helper vs Google directly). One consistent model for the context: the user position is rounded to a
0.001 degree grid (~110 m); target lat/lon use the same grid; the exact target distance is NOT sent; per-POI distance is
bucketed (50 m below 1 km, else 100 m) and bearing rounded to 5 degrees, both computed from the ROUNDED user position.
Heading/pitch are sent to 0.1 degree. Residual: heading + target + a bucketed distance still localises the user to roughly
the grid cell (tens of metres to ~100 m), by design; it cannot be better than the 110 m grid.


## Providers (Claude / Gemini)

`identifyTarget({ provider })`: `'claude'` (default) and `'gemini'` go through the proxy (`provider` is sent
in the body; the worker needs `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`, see `proxy/README.md`);
`'gemini-key'` is "bring your own key": the browser calls
`https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` directly (Google answers the
CORS preflight for any origin and allows the `x-goog-api-key` header; verified 2026-12). Default model
`gemini-3.8-flash` (`DEFAULT_GEMINI_MODEL`), overridable in Settings > Advanced.

- `shared.ts` — system prompt, user prompt, `parseAnswer`, Gemini request/response helpers; the prompt is
  asserted identical to `proxy/worker.js` in `gemini.test.ts`.
- `geminiKey.ts` — key kept only in `localStorage['point.identify.geminiKey']` (not in Settings, so never
  in the settings blob; sent only in the `x-goog-api-key` header, never in a URL, log or capture).
- `settingsUi.ts` — provider select, masked key, remove button, model override (inserted in Settings > Advanced).
