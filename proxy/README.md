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

Request: `GET /?lat=51.47&lon=-0.45&nm=25` → readsb-style JSON (`ac[]` from adsb.lol or
`aircraft[]` from adsb.fi).

Terms: adsb.lol data is ODbL (credit "adsb.lol"); adsb.fi open data is personal /
non-commercial only and requires attribution with a link to adsb.fi.
