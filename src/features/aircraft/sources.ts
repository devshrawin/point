import type { Aircraft } from './types';

export const FT_TO_M = 0.3048;
export const KT_TO_MPS = 0.514444;
export const FPM_TO_MPS = 0.00508;
export const KM_TO_NM = 1 / 1.852;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface Provider {
  id: string;
  name: string;
  buildUrl(lat: number, lon: number, radiusKm: number): string;
  parse(json: unknown, nowMs: number): Aircraft[];
}

type Json = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().replace(/^\./, '');
  return s ? s : undefined;
};

/** readsb-style JSON (adsb.lol, airplanes.live, adsbexchange v2). */
export function parseReadsb(json: unknown, nowMs: number): Aircraft[] {
  const root = json as Json | null;
  // An explicit `"ac": null` (nothing in range) is an empty sky, not a malformed payload.
  const list: unknown = Array.isArray(root?.ac) ? root!.ac : Array.isArray(root?.aircraft) ? root!.aircraft : root?.ac === null || root?.aircraft === null ? [] : undefined;
  if (!Array.isArray(list)) throw new Error('unexpected readsb payload');
  // Ages (`seen`, `seen_pos`) are relative to the server's clock. Anchor them to OUR receive clock
  // (`nowMs`) instead of the server's `now`, so a skewed phone clock cannot mis-extrapolate positions.
  const base = nowMs;
  const out: Aircraft[] = [];
  for (const raw of list as Json[]) {
    const lat = num(raw.lat);
    const lon = num(raw.lon);
    const hex = str(raw.hex);
    if (lat === undefined || lon === undefined || !hex) continue;
    const onGround = raw.alt_baro === 'ground';
    // alt_geom is height above the WGS84 ellipsoid, while observer eye elevation is ~MSL. Flag it so the
    // controller subtracts the geoid undulation (see msl.ts).
    const altGeomFt = num(raw.alt_geom);
    const altBaroFt = num(raw.alt_baro);
    const altFt = altGeomFt ?? altBaroFt ?? 0;
    const rate = num(raw.geom_rate) ?? num(raw.baro_rate);
    const gs = num(raw.gs);
    const seen = num(raw.seen_pos) ?? num(raw.seen) ?? 0;
    out.push({
      id: hex.toLowerCase(),
      callsign: str(raw.flight),
      lat,
      lon,
      altM: onGround ? 0 : altFt * FT_TO_M,
      altEllipsoidal: !onGround && altGeomFt !== undefined,
      trackDeg: num(raw.track),
      speedMps: gs === undefined ? undefined : gs * KT_TO_MPS,
      vertRateMps: rate === undefined ? undefined : rate * FPM_TO_MPS,
      type: str(raw.t),
      reg: str(raw.r),
      squawk: str(raw.squawk),
      onGround,
      lastSeenTs: base - seen * 1000,
    });
  }
  return out;
}

/** OpenSky `states/all` payload (arrays, SI units, times in seconds). */
export function parseOpenSky(json: unknown, nowMs: number): Aircraft[] {
  const root = json as Json | null;
  const states = root?.states;
  if (states === null) return [];
  if (!Array.isArray(states)) throw new Error('unexpected OpenSky payload');
  // `time` and last_contact/time_position are both server clock (s); only their difference is
  // trusted, applied to our receive clock `nowMs`.
  const serverTime = num(root?.time);
  const out: Aircraft[] = [];
  for (const s of states as unknown[][]) {
    const lon = num(s[5]);
    const lat = num(s[6]);
    const hex = str(s[0]);
    if (lat === undefined || lon === undefined || !hex) continue;
    const t = num(s[3]) ?? num(s[4]);
    out.push({
      id: hex.toLowerCase(),
      callsign: str(s[1]),
      lat,
      lon,
      altM: num(s[13]) ?? num(s[7]) ?? 0,
      altEllipsoidal: num(s[13]) !== undefined && s[8] !== true,
      trackDeg: num(s[10]),
      speedMps: num(s[9]),
      vertRateMps: num(s[11]),
      squawk: str(s[14]),
      onGround: s[8] === true,
      lastSeenTs: t === undefined || serverTime === undefined ? nowMs : nowMs - Math.max(0, serverTime - t) * 1000,
    });
  }
  return out;
}

const readsbUrl = (host: string) => (lat: number, lon: number, radiusKm: number) => {
  const nm = Math.min(250, Math.max(1, Math.round(radiusKm * KM_TO_NM)));
  return `https://${host}/v2/point/${lat.toFixed(4)}/${lon.toFixed(4)}/${nm}`;
};

export const adsbLol: Provider = {
  id: 'adsb.lol',
  name: 'adsb.lol',
  buildUrl: readsbUrl('api.adsb.lol'),
  parse: parseReadsb,
};

export const airplanesLive: Provider = {
  id: 'airplanes.live',
  name: 'airplanes.live',
  buildUrl: readsbUrl('api.airplanes.live'),
  parse: parseReadsb,
};

/**
 * Cleans up a pasted Helper address: trims and drops inner whitespace, adds the missing `https://`,
 * upgrades `http://` to `https://` (the page is https, so an http helper would be blocked as mixed
 * content; localhost/private hosts are left alone for development), drops `?query`/`#hash` and trailing
 * slashes. Returns '' for empty input.
 */
export function normalizeHelperUrl(raw: string): string {
  let u = (raw ?? '').replace(/\s+/g, '');
  if (!u) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `https://${u.replace(/^\/+/, '')}`;
  u = u.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const m = /^http:\/\/([^/:]+)/i.exec(u);
  if (m && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]|.*\.local$)/i.test(m[1]!)) u = `https://${u.slice(7)}`;
  return u;
}

/**
 * CORS proxy (see proxy/worker.js): GET `${base}/?lat=&lon=&nm=`. The upstream may be adsb.lol (`ac`)
 * or adsb.fi (`aircraft`); parseReadsb accepts both keys.
 */
export function proxyProvider(baseUrl: string): Provider {
  const base = normalizeHelperUrl(baseUrl);
  return {
    id: 'proxy',
    name: 'adsb.lol / adsb.fi via proxy',
    buildUrl(lat, lon, radiusKm) {
      const nm = Math.min(100, Math.max(1, Math.round(radiusKm * KM_TO_NM)));
      return `${base}/?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&nm=${nm}`;
    },
    parse: parseReadsb,
  };
}

export const openSky: Provider = {
  id: 'opensky',
  name: 'OpenSky Network',
  buildUrl(lat, lon, radiusKm) {
    const dLat = radiusKm / 111.32;
    const dLon = radiusKm / (111.32 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
    const q = new URLSearchParams({
      lamin: (lat - dLat).toFixed(4),
      lamax: (lat + dLat).toFixed(4),
      lomin: (lon - dLon).toFixed(4),
      lomax: (lon + dLon).toFixed(4),
    });
    return `https://opensky-network.org/api/states/all?${q.toString()}`;
  },
  parse: parseOpenSky,
};

/** Primary first. */
export const DEFAULT_PROVIDERS: Provider[] = [adsbLol, airplanesLive, openSky];

export class HttpError extends Error {
  constructor(
    public status: number,
    public retryAfterMs?: number,
  ) {
    super(`HTTP ${status}${status === 429 ? ' (rate limited)' : status === 403 || status === 401 ? ' (access denied)' : status >= 500 ? ' (server error)' : ''}`);
  }
}

export interface SourceOptions {
  fetchImpl?: FetchLike;
  providers?: Provider[];
  now?: () => number;
  /** Minimum gap between polls (any provider). Default 10 s. */
  minIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  timeoutMs?: number;
}

export interface FetchResult {
  aircraft: Aircraft[];
  provider: string;
}

export interface AircraftSource {
  fetchNearby(lat: number, lon: number, radiusKm: number): Promise<FetchResult>;
  /** Earliest epoch ms at which a poll is allowed (rate limit + backoff). */
  nextAllowedAt(): number;
  lastProvider(): string | undefined;
}

interface ProviderState {
  failures: number;
  blockedUntil: number;
  /** Most recent error of this provider (cleared on success). */
  error?: unknown;
}

export function createAircraftSource(opts: SourceOptions = {}): AircraftSource {
  const providers = opts.providers ?? DEFAULT_PROVIDERS;
  const now = opts.now ?? (() => Date.now());
  const minInterval = Math.max(10_000, opts.minIntervalMs ?? 10_000);
  const base = opts.backoffBaseMs ?? 10_000;
  const max = opts.backoffMaxMs ?? 300_000;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const state = new Map<string, ProviderState>(providers.map((p) => [p.id, { failures: 0, blockedUntil: 0 }]));
  let lastPollAt = -Infinity;
  let last: string | undefined;

  const doFetch: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i));

  async function request(p: Provider, url: string): Promise<Aircraft[]> {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    let timedOut = false;
    const timer = ctrl
      ? setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, timeoutMs)
      : undefined;
    try {
      // No custom headers: keeps the request CORS-"simple" (no preflight).
      const res = await doFetch(url, { signal: ctrl?.signal });
      if (!res.ok) {
        const ra = Number(res.headers?.get?.('retry-after'));
        throw new HttpError(res.status, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        if (timedOut) throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s`);
        throw new Error('Not aircraft data (the reply was not JSON)');
      }
      return p.parse(body, now());
    } catch (e) {
      if (timedOut && !(e instanceof HttpError)) throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s`);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    async fetchNearby(lat, lon, radiusKm) {
      const t = now();
      lastPollAt = t;
      for (const p of providers) {
        const st = state.get(p.id)!;
        if (st.blockedUntil > t) continue;
        try {
          const aircraft = await request(p, p.buildUrl(lat, lon, radiusKm));
          st.failures = 0;
          st.blockedUntil = 0;
          st.error = undefined;
          last = p.id;
          return { aircraft, provider: p.id };
        } catch (e) {
          st.error = e;
          st.failures += 1;
          const exp = Math.min(max, base * 2 ** (st.failures - 1));
          const ra = e instanceof HttpError ? e.retryAfterMs ?? 0 : 0;
          st.blockedUntil = now() + Math.max(exp, Math.min(ra, max));
        }
      }
      // Report the error of the highest-priority provider that has one (the user's own helper comes
      // first), not whichever fallback happened to fail last: a CORS TypeError from a fallback must not
      // hide the helper's real "HTTP 429".
      for (const p of providers) {
        const err = state.get(p.id)!.error;
        if (err !== undefined) throw err;
      }
      throw new Error('all providers backing off');
    },
    nextAllowedAt() {
      const earliestProvider = Math.min(...[...state.values()].map((s) => s.blockedUntil));
      return Math.max(lastPollAt + minInterval, earliestProvider);
    },
    lastProvider: () => last,
  };
}
