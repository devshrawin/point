# Aircraft proxy (optional)

Free ADS-B feeds (adsb.lol, adsb.fi) don't send CORS headers, so the browser can't call them
directly. This Cloudflare Worker forwards one validated query and adds CORS.

```bash
cd proxy
npx wrangler login
npx wrangler deploy        # prints https://point-aircraft-proxy.<you>.workers.dev
```

Then build the app with the proxy URL:

```bash
VITE_AIRCRAFT_PROXY=https://point-aircraft-proxy.<you>.workers.dev npm run build
```

or paste the URL in **Settings → Aircraft proxy URL** in the app.

## Restrict origins (optional)

By default the worker answers any origin (`Access-Control-Allow-Origin: *`). To restrict it,
set `ALLOWED_ORIGINS` (comma-separated, exact origins) in `wrangler.toml`:

```toml
[vars]
ALLOWED_ORIGINS = "https://point.example.com,http://localhost:5173"
```

Requests with a missing or non-listed `Origin` get `403`. If every upstream answers `429`,
the worker returns `429` with the upstream `Retry-After`.

Request: `GET /?lat=51.47&lon=-0.45&nm=25` → readsb-style JSON (`ac[]` from adsb.lol or
`aircraft[]` from adsb.fi).

Terms: adsb.lol data is ODbL (credit "adsb.lol"); adsb.fi open data is personal /
non-commercial only and requires attribution with a link to adsb.fi.

## AI "What is that?" (`POST /identify`)

The same worker relays a camera frame plus location context to the Claude Messages API
(vision) and returns a short answer. The API key stays on the worker, never in the app.

```bash
cd proxy
npx wrangler secret put ANTHROPIC_API_KEY      # paste your key when prompted
```

`wrangler.toml` vars:

```toml
[vars]
ALLOWED_ORIGINS = "https://point.example.com,http://localhost:5173"   # REQUIRED for /identify
IDENTIFY_MODEL = "claude-haiku-5-5"        # optional; default claude-haiku-5-5
IDENTIFY_RATE_PER_MIN = "10"               # optional; per-IP, best effort; 0 disables
```

- If `ALLOWED_ORIGINS` is unset, `/identify` answers `403 configure ALLOWED_ORIGINS` so the
  worker cannot become an open paid relay. (The aircraft route still works without it.)
- Request: `POST /identify`, `Content-Type: application/json`, body <= 1.5 MB:
  `{ "image": "<base64 JPEG, no data: prefix>", "context": { user:{lat,lon}, heading, pitch,
  target:{lat,lon,distanceM,elevationM,method}, pois:[{name,kind,distanceM,bearingDeg}] (max 8), localTime } }`.
- Response: `{ name, kind, confidence (0-1), summary, facts[], usedContext[] }`. If the model's
  reply is not valid JSON you get `{ name: null, summary: <text>, ... }`.
- Errors: `400` bad body/image/context, `403` origin, `413` too large, `415` content-type,
  `429` (own limiter or upstream; includes `Retry-After`), `502` upstream failure/timeout (20 s),
  `503` key not configured.
- The per-IP limiter is an in-memory Map per Worker isolate: a speed bump, not a guarantee.
  For hard limits use Cloudflare Rate Limiting rules.

Cost: the default model (Haiku 5.5, about $0.10 / $0.50 per million input / output tokens at the
time of writing) costs a small fraction of a cent per tap (one downscaled image is roughly 1-1.5k
input tokens, plus at most 400 output tokens). Larger models (e.g. `claude-sonnet-5-5`) are
more accurate and cost more; check current pricing before switching.

Privacy: each tap sends the camera frame and the user's location, heading and nearby place
names to Anthropic through your worker. The worker stores nothing and logs nothing itself, but
Anthropic's data handling applies; tell your users. The app asks for confirmation on first use.
