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

or paste the URL in **••• → Settings → Advanced → Helper address** in the app.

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

## Cost protection (read before enabling `/identify`)

`POST /identify` spends your Anthropic credit on every call. Treat the worker's own checks as a speed bump,
not a guarantee:

- **The `Origin` header is spoofable outside browsers.** `ALLOWED_ORIGINS` only stops other *websites* from
  using your worker from a visitor's browser; `curl` or a script can send any `Origin` it likes.
- **The per-isolate rate limiter is best effort.** Its counters live in one Worker isolate's memory, reset on
  restart and are not shared between isolates or locations, so a determined client can exceed it.
- **`https://<user>.github.io` is one origin shared by every project under that account.** Allowing it
  allows all of those sites (and anything an attacker publishes under the same user), not just Point.
  Use a custom domain if you can.

Do these as well:

1. Add a **Cloudflare rate-limiting rule** (Security > WAF > Rate limiting rules) on the path `/identify`,
   e.g. 10 requests per minute per IP, action Block. This is enforced at the edge for all isolates.
2. Set a **Workers spend cap / usage notifications** in the Cloudflare dashboard so a flood cannot run up
   Workers charges.
3. Set a **spend limit on the Anthropic API key** (Anthropic Console > Limits / workspace spend limit) and use
   a dedicated key for this worker so it can be revoked on its own.
4. Optional, stronger: **Cloudflare Turnstile.** The client obtains a Turnstile token in the page and sends it
   with the request; the worker verifies it against `https://challenges.cloudflare.com/turnstile/v0/siteverify`
   with your secret before calling Anthropic, and rejects with `403` otherwise. This is not implemented here.

## AI "What is that?" (`POST /identify`)

The same worker relays a camera frame plus location context to the Claude Messages API
(vision) and returns a short answer. The API key stays on the worker, never in the app.

```bash
cd proxy
npm install                                    # installs @anthropic-ai/sdk + wrangler
npx wrangler secret put ANTHROPIC_API_KEY      # paste your key when prompted
```

`wrangler.toml` vars:

```toml
[vars]
ALLOWED_ORIGINS = "https://point.example.com,http://localhost:5173"   # REQUIRED for /identify
IDENTIFY_MODEL = "claude-haiku-5-5"        # optional; default claude-opus-5-5
IDENTIFY_RATE_PER_MIN = "10"               # optional; per-IP, best effort; 0 disables
```

- If `ALLOWED_ORIGINS` is unset, `/identify` answers `403 configure ALLOWED_ORIGINS` so the
  worker cannot become an open paid relay. (The aircraft route still works without it.)
- Request: `POST /identify`, `Content-Type: application/json`, body <= 1.5 MB:
  `{ "image": "<base64 JPEG, no data: prefix>", "context": { user:{lat,lon}, heading, pitch,
  target:{lat,lon,distanceM,elevationM,method}, pois:[{name,kind,distanceM,bearingDeg}] (max 8), localTime } }`.
- Optional `"provider": "claude" | "gemini"` in the body picks the model vendor; otherwise `IDENTIFY_PROVIDER`
  (default `claude`). If that provider's key is not set the worker answers `400` ("provider ... is not configured").
- Response: `{ name, kind, confidence (0-1), summary, facts[], usedContext[] }`. If the model's
  reply is not valid JSON you get `{ name: null, summary: <text>, ... }`.
- Errors: `400` bad body/image/context, `403` origin, `413` too large, `415` content-type,
  `429` (own limiter or upstream; includes `Retry-After`), `502` upstream failure/timeout (20 s),
  `503` key not configured.
- The per-IP limiter is an in-memory Map per Worker isolate: a speed bump, not a guarantee.
  For hard limits use Cloudflare Rate Limiting rules.

### Gemini provider

```bash
npx wrangler secret put GEMINI_API_KEY         # key from Google AI Studio
```

Optional vars: `IDENTIFY_PROVIDER = "gemini"` (make it the default), `GEMINI_MODEL` (default
`gemini-3.8-flash`, the newest stable Flash model with image input per
https://aistudio.google.com/docs/models; letters, digits, `.`, `_`, `-` only). The worker calls
`POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` with `fetch`
(header `x-goog-api-key`, image as `inline_data` image/jpeg, `responseMimeType: application/json`,
`thinkingLevel: LOW` on Gemini 3+), using the same prompt and the same result parser as Claude. Origin allowlist,
body cap, per-IP limiter and the 20 s upstream timeout apply identically. Upstream `429` is relayed with
`Retry-After`; `401/403` become `502 upstream auth error`; safety blocks return a polite null answer.
Cost: Flash is roughly $0.75 / $3.75 per MTok until 2026-12-31 and $1.50 / $7.50 after (free tier exists); one frame is
about 1-1.5k input tokens. Check current pricing. Cap spend in Google AI Studio as well.

Model and cost (Claude): the worker uses the official `@anthropic-ai/sdk` (`maxRetries: 1`, 20 s timeout).
The default model is `claude-opus-5-5` (about $4 / $20 per million input / output tokens). If cost
matters more than accuracy, set `IDENTIFY_MODEL = "claude-haiku-5-5"`: it is roughly 40x cheaper
($0.10 / $0.50 per MTok) and costs a small fraction of a cent per tap (one downscaled image is about
1-1.5k input tokens). `claude-sonnet-5-5` sits in between. Check current pricing before switching.

Per-model request options (set automatically; temperature/top_p/top_k are never sent):

| Model | max_tokens | thinking | effort | server-side fallbacks |
| --- | --- | --- | --- | --- |
| `claude-opus-5-5` (default) | 2000 | omitted (cannot be disabled; shares the budget) | low | yes |
| `claude-sonnet-5-5` | 1000 | `between_tools` | low | yes |
| `claude-haiku-5-5` | 600 | `disabled` | low | no |
| anything else | 1000 | omitted | omitted | no |

Fallbacks use `client.beta.messages.create` with `betas: ['server-side-fallback-2026-07-01']` and
`fallbacks: 'default'`. A `refusal` stop reason returns a polite null answer; `max_tokens` parses
whatever text arrived (or a short "ran out of room" summary). Upstream errors map to: `429` for rate
limits (with `Retry-After`), `502` for auth/permission ("upstream auth error"), timeout, connection
and other API errors.

Privacy: each tap sends the camera frame and the user's location, heading and nearby place
names to Anthropic through your worker. The worker stores nothing and logs nothing itself, but
Anthropic's data handling applies; tell your users. The app asks for confirmation on first use.

## Quick setup from a phone (aircraft only, no tools needed)

Free ADS-B services (adsb.lol, adsb.fi) don't send CORS headers, so the browser can't call them
directly. `aircraft-paste.js` is a dependency-free Worker you can paste in the Cloudflare dashboard:

1. Sign in at dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker** → name it
   (e.g. `point-planes`) → **Deploy**.
2. **Edit code** → select all, delete → paste the whole of `proxy/aircraft-paste.js` → **Deploy**.
3. Copy the worker URL: it is shown at the top of the Worker's page in the dashboard (Workers & Pages → your worker), in the form `https://point-planes.<you>.workers.dev`.
   Test it: open `https://point-planes.<you>.workers.dev/?lat=19.07&lon=72.87&nm=30` in a browser. JSON with an `ac` array (possibly empty) means it works; `400` means a parameter is missing.
4. In Point: **••• → Settings → Advanced → Helper address** → paste the URL.
5. **••• → Aircraft** on.

If you host Point somewhere other than `https://devshrawin.github.io`, add that origin to
`ALLOWED_ORIGINS` at the top of the file. Free tier: 100k requests/day.
