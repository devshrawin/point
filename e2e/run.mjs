// End-to-end test: builds a dev server, drives Chromium with Playwright, and serves
// every external request (OSM tiles, Terrarium, Overpass) from synthetic local data.
// Usage: npm run e2e   (uses the preinstalled Chromium; never downloads browsers)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';

process.env.POINT_NO_SSL = '1'; // http://localhost is a secure context already
const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}
const { createServer } = await import('vite');

const CHROMIUM = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const SHOT_DIR = process.env.E2E_SHOT_DIR ?? '/tmp/claude-0/s/561237625876/scratchpad';
const SHOT = `${SHOT_DIR}/e2e-main.png`;
const ORIGIN = { latitude: 46.5, longitude: 8.0 };

// ---------- synthetic data ----------
const crcTable = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (buf) => {
  let c = -1;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, rgbaAt) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = rgbaAt(x, y);
      raw.set([r, g, b, a], y * (width * 4 + 1) + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const blankTile = png(256, 256, () => [226, 232, 238, 255]);

const terrariumPx = (elev) => {
  const v = elev + 32768;
  return [Math.floor(v / 256), Math.floor(v) % 256, Math.floor((v % 1) * 256), 255];
};
const RIDGE_LON = ORIGIN.longitude + 3000 / (111195 * Math.cos((ORIGIN.latitude * Math.PI) / 180));
const RIDGE_END = ORIGIN.longitude + 3400 / (111195 * Math.cos((ORIGIN.latitude * Math.PI) / 180));
function terrariumTile(z, x, scenario) {
  const n = 2 ** z * 256;
  const row = [];
  for (let px = 0; px < 256; px++) {
    const lon = ((x * 256 + px + 0.5) / n) * 360 - 180;
    row.push(scenario === 'ridge' && lon >= RIDGE_LON && lon <= RIDGE_END ? terrariumPx(500) : terrariumPx(0));
  }
  return png(256, 256, (px) => row[px]);
}

let identifyMode = 'ok';
let airHandler = null; // (route, cors) => Promise, overrides the helper (proxy.test) aircraft reply when set
const airCalls = [];
const identifyPosts = [];
const geminiCalls = [];
const E2E_FAKE_KEY = 'AIzaFAKE-e2e-not-a-real-key-0000';
const IDENTIFY_MOCK = {
  name: 'Testhorn',
  kind: 'peak',
  confidence: 0.8,
  summary: 'A pyramid-shaped peak straight ahead, matching the Testhorn POI on this bearing.',
  facts: ['Summit at about 2500 m'],
  usedContext: ['POI on bearing'],
};

async function routeSynthetic(context, scenario, log) {
  await context.route(/tile\.openstreetmap\.org|elevation-tiles-prod|overpass-api\.de|api\.adsb\.lol|proxy\.test|generativelanguage\.googleapis\.com/, async (route) => {
    const url = route.request().url();
    log.push(url);
    if (url.includes('tile.openstreetmap.org')) return route.fulfill({ contentType: 'image/png', body: blankTile });
    const cors = { 'access-control-allow-origin': '*' };
    if (url.includes('overpass-api.de')) {
      return route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify(OVERPASS_MOCK) });
    }
    if (url.includes('api.adsb.lol')) {
      return route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify({ now: Date.now(), ac: [planeRec()] }) });
    }
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const h = { ...cors, 'access-control-allow-headers': 'content-type,x-goog-api-key', 'access-control-allow-methods': 'POST, OPTIONS' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: h });
      geminiCalls.push({ url, key: route.request().headers()['x-goog-api-key'], body: route.request().postData() ?? '' });
      return route.fulfill({
        contentType: 'application/json',
        headers: h,
        body: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(IDENTIFY_MOCK) }] }, finishReason: 'STOP' }] }),
      });
    }
    if (url.includes('proxy.test') && url.endsWith('/identify')) {
      const h = { ...cors, 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-expose-headers': 'Retry-After' };
      if (identifyMode === 'offline') return route.abort('internetdisconnected');
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: h });
      identifyPosts.push(route.request().postData() ?? '');
      if (identifyMode === 'delay') await new Promise((r) => setTimeout(r, 4000));
      if (identifyMode === 'http500') return route.fulfill({ status: 500, headers: h, contentType: 'application/json', body: '{"error":"boom"}' });
      if (identifyMode === 'rate-limit') {
        return route.fulfill({ status: 429, headers: { ...h, 'retry-after': '7' }, contentType: 'application/json', body: JSON.stringify({ error: 'rate limited' }) });
      }
      return route.fulfill({ contentType: 'application/json', headers: h, body: JSON.stringify(IDENTIFY_MOCK) });
    }
    if (url.includes('proxy.test') && airHandler) {
      airCalls.push(Date.now());
      return airHandler(route, cors);
    }
    if (url.includes('proxy.test')) {
      // adsb.fi-style key from the CORS proxy
      return route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify({ now: Date.now(), aircraft: [planeRec()] }) });
    }
    const m = url.match(/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/);
    return route.fulfill({
      contentType: 'image/png',
      headers: { 'access-control-allow-origin': '*' },
      body: terrariumTile(+m[1], +m[2], scenario),
    });
  });
}

// Mock POIs / aircraft near ORIGIN.
const M_LAT = 111195;
const M_LON = M_LAT * Math.cos((ORIGIN.latitude * Math.PI) / 180);
const offsetPoint = (bearingDeg, distM) => ({
  lat: ORIGIN.latitude + (distM * Math.cos((bearingDeg * Math.PI) / 180)) / M_LAT,
  lon: ORIGIN.longitude + (distM * Math.sin((bearingDeg * Math.PI) / 180)) / M_LON,
});
const peak = (id, name, bearing, dist, ele) => ({
  type: 'node',
  id,
  ...offsetPoint(bearing, dist),
  tags: { natural: 'peak', name, ...(ele ? { ele: String(ele) } : {}) },
});
const OVERPASS_MOCK = {
  elements: [
    peak(1, 'Testhorn', 0, 5000, 2500),
    peak(2, 'Ostspitze', 90, 8000, 2800),
    peak(3, 'Suedkamm', 180, 12000, null),
    // The user's own spot (60 m away, straight ahead): never a tag, never the answer.
    { type: 'node', id: 4, ...offsetPoint(0, 60), tags: { man_made: 'tower', name: 'Home Tower' } },
  ],
};
const PLANE = offsetPoint(20, 15000);
const planeRec = () => ({
  hex: 'abc123',
  flight: 'TST123  ',
  lat: PLANE.lat,
  lon: PLANE.lon,
  alt_baro: 20000,
  alt_geom: 20000,
  gs: 100,
  track: 90,
  t: 'A320',
  r: 'HB-TST',
  seen_pos: 0,
});

// ---------- helpers ----------
const setRange = (page, testId, value) =>
  page.evaluate(
    ([id, v]) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    [testId, value],
  );
const text = (page, id) => page.locator(`[data-testid="${id}"]`).innerText();
// Friendly distance readout ("3.0 km away", "about 90 m away") as km/m numbers.
const distText = (page) => page.evaluate(() => document.querySelector('[data-testid="hud-distance"]').textContent);
// Technical readouts are hidden on the main screen (they live in the More sheet); read them as text.
const tc = (page, id) => page.evaluate((i) => document.querySelector(`[data-testid="${i}"]`).textContent, id);
const labelShown = (page) => page.evaluate(() => !document.querySelector('[data-testid="hud-target"]').classList.contains('hidden'));
// "3.0 km away" or, when the estimate is rough, "about 3 km away".
const KM3 = /^(about )?3(\.\d)? km away$/;

async function openApp(browser, base, scenario, { shot = false, hash = '', settings = null, startShot = null, query = '' } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    geolocation: ORIGIN,
    permissions: ['geolocation', 'camera'],
  });
  const requests = [];
  await routeSynthetic(context, scenario, requests);
  // First-run hint would cover the toolbar; scenario `hint` leaves it enabled.
  if (scenario !== 'hint' && scenario !== 'calib') await context.addInitScript(() => localStorage.setItem('point.hint.v1', '1'));
  if (settings) {
    await context.addInitScript((v) => localStorage.setItem('point.settings.v1', JSON.stringify(v)), settings);
  }
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e.message); if (process.env.E2E_VERBOSE) console.log('PAGEERROR', e.message); });
  page.on('console', (m) => (m.type() === 'error' || (m.type() === 'warning' && /cannot fit within canvas/.test(m.text()))) && errors.push(m.text()));
  await page.goto(`${base}?debug=1${scenario === 'calib' ? '' : '&nocal=1'}${query}${hash}`);
  await page.locator('[data-testid="start-screen"]').waitFor();
  if (startShot) await page.screenshot({ path: startShot });
  await page.locator('[data-testid="start-button"]').click();
  await page.locator('[data-testid="hud"]').waitFor();
  return { context, page, errors, requests, shot };
}

// ---------- run ----------
const server = await createServer({ configFile: './vite.config.ts', server: { port: Number(process.env.E2E_PORT ?? 5199), strictPort: true, host: '127.0.0.1' }, logLevel: 'warn' });
await server.listen();
const base = `http://127.0.0.1:${process.env.E2E_PORT ?? 5199}/`;
const browser = await playwright.chromium.launch({
  executablePath: CHROMIUM,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
  ],
});

let failed = false;
try {
  // Scenario 1: 500 m ridge 3 km east.
  {
    const { context, page, errors, requests } = await openApp(browser, base, 'ridge');
    await page.locator('.maplibregl-canvas').waitFor();
    assert.equal(await page.locator('.maplibregl-canvas').count(), 1, 'map canvas present');
    assert.ok(await page.locator('[data-testid="debug-panel"]').isVisible(), 'debug panel visible');

    await setRange(page, 'debug-heading', 90);
    await setRange(page, 'debug-pitch', 0);
    // Flat ground gives a curvature-horizon hit at ~4.8 km; wait for the ridge (~3.0 km) instead.
    await page.waitForFunction((re) => new RegExp(re).test(document.querySelector('[data-testid="hud-distance"]').textContent), KM3.source);
    // The answer floats over the crosshair as a label; technical readouts are not on the main screen.
    assert.ok(await page.locator('[data-testid="hud-label"]').isVisible(), 'answer label visible');
    assert.equal(await page.locator('[data-testid="hud-details"]').isVisible(), false, 'technical readouts hidden');
    assert.ok(await page.locator('[data-testid="locked-on"]').isVisible(), '"Locked on" capsule when the answer first settles');
    assert.equal(await tc(page, 'facing'), 'Facing east', 'facing line in words');
    assert.match(await tc(page, 'hud-heading'), /^90° E$/);
    assert.match(await tc(page, 'hud-pitch'), /^\+0\.0°$/);
    const target = `${await distText(page)} · ${await tc(page, 'hud-name')} · ${await tc(page, 'hud-confidence')}`;
    const km = /^(?:about )?(\d+(?:\.\d)?) km away · Hill or mountain · (Pretty sure|Rough guess)$/.exec(target);
    assert.ok(km, `target readout format: ${target}`);
    assert.ok(Math.abs(parseFloat(km[1]) - 3.0) < 0.15, `ridge distance ~3 km, got ${km[1]}`);
    assert.match(await tc(page, 'hud-elev'), /^\d+ m$/, 'ground height in details');
    assert.match((await page.locator('[data-testid="hud-label"]').getAttribute('aria-label')) ?? '', /^Hill or mountain, (about )?3(\.0)? km away/, 'label accessible name');
    assert.equal(await page.getByText('Hold steady').count(), 0, 'no "Hold steady" message');
    // "Locked on" fades after a few seconds.
    await page.locator('[data-testid="locked-on"]').waitFor({ state: 'hidden', timeout: 6000 });

    // Low-pass: a quick flick away and back (< debounce) must not change the label or show a hint.
    const flicker = await page.evaluate(async () => {
      const q = (id) => document.querySelector(`[data-testid="${id}"]`);
      const seen = new Set([q('hud-name').textContent]);
      let statusShown = false;
      const mo = new MutationObserver(() => {
        seen.add(q('hud-name').textContent);
        if (!q('hud-status').classList.contains('hidden')) statusShown = true;
      });
      mo.observe(q('hud'), { subtree: true, childList: true, characterData: true, attributes: true });
      const set = (v) => {
        const e = q('debug-heading');
        e.value = String(v);
        e.dispatchEvent(new Event('input', { bubbles: true }));
      };
      set(200);
      await new Promise((r) => setTimeout(r, 150));
      set(90);
      await new Promise((r) => setTimeout(r, 900));
      mo.disconnect();
      return { names: [...seen], statusShown };
    });
    assert.deepEqual(flicker.names, ['Hill or mountain'], `label kept through a quick flick: ${flicker.names}`);
    assert.equal(flicker.statusShown, false, 'no hint capsule during a quick flick');

    await setRange(page, 'debug-pitch', 2.5);
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-pitch"]').textContent === '+2.5°');
    await setRange(page, 'debug-heading', 135);
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-heading"]').textContent === '135° SE');
    await page.waitForFunction(() => document.querySelector('[data-testid="facing"]').textContent === 'Facing southeast');
    // Back to the ridge heading for locking.
    await setRange(page, 'debug-heading', 90);
    await setRange(page, 'debug-pitch', 0);
    await page.waitForFunction((re) => new RegExp(re).test(document.querySelector('[data-testid="hud-distance"]').textContent), KM3.source);

    assert.equal(await tc(page, 'locks-count'), '0');
    assert.equal(await page.locator('[data-testid="locks-count"]').isVisible(), false, 'no badge without pins');
    await page.locator('[data-testid="shutter"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('.toast', { hasText: 'Pinned Hill or mountain' }).waitFor();
    assert.ok(await page.locator('[data-testid="locks-count"]').isVisible(), 'pin badge shows the count');
    await page.locator('[data-testid="locks-button"]').click();
    assert.equal(await page.locator('[data-testid="lock-item"]').count(), 1, 'lock listed');
    await page.getByRole('button', { name: 'Done' }).last().click();

    // Tapping the label opens the More sheet with the same answer.
    await page.locator('[data-testid="hud-label"]').click();
    await page.locator('[data-testid="more-sheet"]').getByRole('dialog').waitFor({ state: 'visible' });
    assert.match(await page.locator('[data-testid="more-sheet"]').innerText(), /Hill or mountain/, 'More sheet names the answer');
    await page.keyboard.press('Escape');
    await page.locator('[data-testid="more-sheet"]').getByRole('dialog').waitFor({ state: 'hidden' });

    // Minimap grows into the map card: title, distance + direction, Directions link; × closes it.
    const card = page.locator('[data-testid="map-card"]');
    assert.equal(await card.isVisible(), false, 'map card closed at start');
    const miniBox = await page.locator('.mini').boundingBox();
    assert.ok(miniBox.width >= 56 && miniBox.width <= 70, `minimap ~64px (${miniBox.width})`);
    await page.locator('[data-testid="minimap"]').click();
    await card.waitFor({ state: 'visible' });
    await page.waitForTimeout(700);
    assert.equal(await page.locator('[data-testid="map-card"] .maplibregl-canvas').count(), 1, 'the one map moved into the card');
    assert.equal(await page.locator('.maplibregl-canvas').count(), 1, 'still a single map');
    assert.equal(await tc(page, 'map-title'), 'Hill or mountain');
    assert.match(await tc(page, 'map-sub'), /^(about )?3\.\d km east$/, 'distance and direction in words');
    const href = await page.locator('[data-testid="map-directions"]').getAttribute('href');
    assert.match(href, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=46\.\d+,8\.0\d+$/, `directions link: ${href}`);
    const cb = await card.boundingBox();
    assert.ok(cb.height > 844 * 0.4 && cb.y + cb.height <= 844, 'card covers the lower half');
    assert.ok((await page.locator('[data-testid="hud-label"]').boundingBox()).y > 40, 'label still visible above the card');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-mapcard.png` });
    await page.locator('[data-testid="map-north"]').click();
    assert.equal(await page.locator('[data-testid="map-north"]').getAttribute('aria-label'), 'Turn map to face your direction', 'north-up toggle');
    await page.locator('[data-testid="map-north"]').click();
    await page.locator('[data-testid="map-save"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '2');
    await page.locator('[data-testid="map-close"]').click();
    await card.waitFor({ state: 'hidden' });
    await page.waitForTimeout(700);
    assert.equal(await page.locator('.mini .maplibregl-canvas').count(), 1, 'map back in the minimap');

    // Screenshot of the main view (let map tiles settle).
    await page.waitForTimeout(1200);
    fs.mkdirSync(SHOT.replace(/\/[^/]+$/, ''), { recursive: true });
    await page.screenshot({ path: SHOT });

    assert.ok(requests.some((u) => u.includes('elevation-tiles-prod')), 'terrarium tiles requested via route');
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    console.log('page errors:', errors);
    assert.deepEqual(real, [], 'no page errors');
    await context.close();
    console.log('ok  ridge scenario:', target);
  }

  // Scenario 2: flat ground at 0 m.
  {
    const { context, page } = await openApp(browser, base, 'flat');
    await setRange(page, 'debug-heading', 10);
    await setRange(page, 'debug-pitch', -1);
    await page.waitForFunction(() => /^about \d+ m away$/.test(document.querySelector('[data-testid="hud-distance"]').textContent));
    const t = await distText(page);
    const m = /^about (\d+) m away$/.exec(t);
    assert.ok(m, `flat target format: ${t}`);
    // 1.6 m eye height / tan(1 deg) = 91.7 m. A grazing ray is a rough guess, so the label rounds to 50 m.
    const rough = await page.locator('[data-testid="hud-label"]').evaluate((e) => e.classList.contains('rough'));
    assert.ok(Math.abs(+m[1] - 92) <= (rough ? 10 : 3), `flat distance ~92 m, got ${m[1]} (rough ${rough})`);

    await setRange(page, 'debug-pitch', 10);
    await page.waitForFunction(() => /^Tilt down a little$/.test(document.querySelector('[data-testid="hud-status"]').textContent));
    assert.equal(await labelShown(page), false, 'no answer label while aiming at the sky');
    assert.ok(await page.locator('[data-testid="hud-status"]').isVisible(), 'hint capsule under the crosshair');

    await page.locator('[data-testid="shutter"]').click();
    assert.equal(await tc(page, 'locks-count'), '0', 'cannot lock the sky');

    // Manual distance lives in the map card.
    await page.locator('[data-testid="minimap"]').click();
    await page.locator('[data-testid="map-card"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="mode-toggle"]').click();
    await setRange(page, 'manual-slider', 500); // ~707 m
    await page.waitForFunction(() => /^about 7\d\d m away$/.test(document.querySelector('[data-testid="hud-distance"]').textContent));
    assert.equal(await tc(page, 'hud-name'), 'Your distance');
    await page.waitForFunction(() => document.querySelector('[data-testid="map-title"]').textContent === 'Your distance');
    // Escape closes the card and gives focus back to the minimap.
    await page.keyboard.press('Escape');
    await page.locator('[data-testid="map-card"]').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'minimap', 'focus back on the minimap');
    await context.close();
    console.log('ok  flat scenario:', t);
  }

  // Scenario 3: AR POIs, sky, aircraft, POI target, pins (flat terrain).
  {
    const { context, page, errors, requests } = await openApp(browser, base, 'flat', { settings: { aircraftProxy: 'https://proxy.test' } });
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await setRange(page, 'debug-heading', 0);
    await setRange(page, 'debug-pitch', 15); // peaks sit ~26 deg up; keep labels away from the top edge

    // POI label visible in the camera pane when aiming at the mock peak.
    const pill = page.locator('.pt-ar-pill', { hasText: 'Testhorn' });
    await pill.waitFor({ state: 'visible', timeout: 15000 });
    const pane = await page.locator('.pane-camera').boundingBox();
    const pb = await pill.boundingBox();
    assert.ok(pb.x >= pane.x && pb.x + pb.width <= pane.x + pane.width && pb.y >= pane.y && pb.y + pb.height <= pane.y + pane.height, 'POI label inside camera pane');
    assert.match(await pill.innerText(), /5\.6 km/, 'POI slant distance on label');
    assert.equal(await page.locator('.pt-ar-pill', { hasText: 'Home Tower' }).count(), 0, 'the place the user is at is not tagged');

    // Sky layer: canvas present, sized to the pane; toggle hides/shows it.
    const canvas = page.locator('.pt-sky-canvas');
    assert.equal(await canvas.count(), 1, 'sky canvas');
    assert.ok((await canvas.boundingBox()).width > 300, 'sky canvas sized to pane');
    const openSettings = async () => {
      await page.locator('[data-testid="more-button"]').click();
      await page.locator('[data-testid="settings-button"]').click();
    };
    const closeSheet = () => page.getByRole('button', { name: 'Done' }).last().click();
    await openSettings();
    await page.locator('[data-testid="set-sky"]').uncheck();
    await canvas.waitFor({ state: 'hidden', timeout: 3000 }); // settings apply is debounced
    assert.equal(await canvas.isVisible(), false, 'sky hidden when toggled off');
    await page.locator('[data-testid="set-sky"]').check();
    await canvas.waitFor({ state: 'visible', timeout: 3000 });
    assert.ok(await canvas.isVisible(), 'sky visible when toggled on');
    // Sun calibration control shows the safety text.
    assert.ok(await page.locator('.pt-sky-calibrate').count(), 'sun calibrate button in settings');
    await page.locator('.pt-sky-calibrate button', { hasText: 'Calibrate compass with sun' }).click();
    assert.ok(await page.locator('.pt-sky-warn', { hasText: 'Never look directly at the sun' }).isVisible(), 'sun safety text');
    await page.locator('.pt-sky-calibrate button', { hasText: 'Cancel' }).click();

    // Aircraft: off by default, label appears after toggling on; attribution shown.
    assert.equal(await page.locator('.pt-air-label').count(), 0, 'no aircraft label by default');
    assert.ok(await page.evaluate(() => document.querySelector('[data-testid="air-attrib"]').classList.contains('hidden')), 'attribution hidden when off');
    await page.locator('[data-testid="set-aircraft"]').check();
    await closeSheet();
    // Full-bleed portrait camera: ~26 deg across, so turn towards the plane (bearing 20).
    await setRange(page, 'debug-heading', 14);
    const plane = page.locator('.pt-air-label', { hasText: 'TST123' });
    await plane.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await tc(page, 'air-attrib'), /Aircraft data: adsb\.lol \(ODbL\)/, 'aircraft attribution');
    assert.ok(!(await page.evaluate(() => document.querySelector('[data-testid="air-attrib"]').classList.contains('hidden'))), 'attribution shown (in the map card)');
    await page.waitForTimeout(600);
    for (const r of await page.locator('.pt-air-edge b').evaluateAll((ns) => ns.filter((n) => n.offsetParent).map((n) => n.getBoundingClientRect().toJSON()))) {
      assert.ok(r.left >= 0 && r.right <= 390, `edge label inside pane: ${JSON.stringify(r)}`);
    }
    await page.screenshot({ path: `${SHOT_DIR}/e2e-ar.png` });
    await plane.click();
    assert.ok(await page.locator('.pt-air-card', { hasText: 'A320' }).isVisible(), 'aircraft detail card');
    await page.locator('.pt-air-close').click();
    await setRange(page, 'debug-heading', 0);
    await pill.waitFor({ state: 'visible', timeout: 5000 });

    // AR tags are faint text tags: no pill background.
    assert.equal(await pill.evaluate((e) => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)', 'borderless tag');
    // Tap POI label -> target.
    await pill.click();
    await page.waitForFunction(() => /^Testhorn$/.test(document.querySelector('[data-testid="hud-name"]').textContent) && !document.querySelector('[data-testid="hud-target"]').classList.contains('hidden'));
    assert.match(await distText(page), /^5\.0 km away$/);
    assert.equal(await tc(page, 'hud-confidence'), 'Pretty sure');
    await page.waitForFunction(() => ![...document.querySelectorAll('.pt-ar-pill')].some((e) => /Testhorn/.test(e.textContent)), null, { timeout: 2000 }).catch(() => undefined);
    assert.equal(await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).count(), 0, 'the answer is not repeated as a tag');
    await page.locator('[data-testid="shutter"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('.toast', { hasText: 'Pinned Testhorn' }).waitFor();
    await page.locator('[data-testid="poi-clear"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-target"]').classList.contains('hidden') || !/Testhorn/.test(document.querySelector('[data-testid="hud-name"]').textContent));

    // Pins: Navigate shows the arrow; export downloads GeoJSON.
    await page.locator('[data-testid="locks-button"]').click();
    assert.match(await page.locator('[data-testid="lock-item"]').first().innerText(), /Testhorn/, 'poi pin named');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-testid="export-geojson"]').click()]);
    const gj = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
    assert.equal(gj.type, 'FeatureCollection');
    assert.equal(gj.features.length, 1);
    await page.locator('[data-testid="pin-navigate"]').first().click();
    await page.locator('.nav-card .pt-tri-arrow').waitFor({ state: 'visible' });
    assert.match(await page.locator('.nav-card .pt-tri-arrow-dist').innerText(), /km/, 'nav distance');
    await page.locator('[data-testid="nav-stop"]').click();
    assert.equal(await page.locator('.nav-card').isVisible(), false, 'nav stopped');

    // Triangulation: sighting 1 aimed east at a target 3 km away, move (tap map), sighting 2.
    const T = offsetPoint(90, 3000);
    const bearingTo = (a, b) => {
      const dy = (b.lat - a.lat) * M_LAT;
      const dx = (b.lon - a.lon) * M_LON;
      return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
    };
    await setRange(page, 'debug-heading', 90);
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="more-tri"]').click();
    const sheet = page.locator('.pt-tri-sheet.pt-tri-open');
    await sheet.waitFor();
    await sheet.getByRole('button', { name: 'Record sighting' }).click();
    await sheet.getByRole('button', { name: 'Record sighting 2' }).waitFor();
    // Debug: tapping the (big) map sets the position. Open the card from under the sheet.
    await page.evaluate(() => document.querySelector('[data-testid="minimap"]').click());
    await page.locator('[data-testid="map-card"]').waitFor({ state: 'visible' });
    await page.waitForTimeout(700);
    const mb = await page.locator('.maplibregl-canvas').boundingBox();
    const before = await text(page, 'debug-pos');
    // Heading-up map aimed east: left of the centre line is north of the first sighting line.
    await page.mouse.click(mb.x + mb.width / 2 - 110, mb.y + 250);
    await page.waitForFunction((b) => document.querySelector('[data-testid="debug-pos"]').textContent !== b, before);
    const [la, lo] = (await text(page, 'debug-pos')).replace('pos: ', '').split(',').map(Number);
    const p2 = { lat: la, lon: lo };
    const brg2 = Math.round(bearingTo(p2, T));
    await setRange(page, 'debug-heading', brg2 % 360);
    await page.waitForTimeout(700); // session polls the live position every 500 ms
    await sheet.getByRole('button', { name: /Record sighting/ }).click();
    await page.locator('.pt-tri-big').waitFor({ timeout: 5000 });
    const big = await page.locator('.pt-tri-big').innerText();
    const dm = /^([\d.]+) (km|m)$/.exec(big);
    assert.ok(dm, `triangulation distance format: ${big}`);
    const got = parseFloat(dm[1]) * (dm[2] === 'km' ? 1000 : 1);
    const truth = Math.hypot((T.lat - p2.lat) * M_LAT, (T.lon - p2.lon) * M_LON);
    assert.ok(Math.abs(got - truth) / truth < 0.15, `triangulated ${got} m vs true ${Math.round(truth)} m`);
    await sheet.getByRole('button', { name: 'Show on map' }).click();
    await page.waitForTimeout(1500);
    assert.ok(await page.locator('[data-testid="map-card"]').isVisible(), 'triangulation shown in the map card');
    await page.screenshot({ path: `${SHOT_DIR}/e2e-tri.png` });
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="more-tri"]').click();
    await sheet.getByRole('button', { name: 'Save as pin' }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '2');

    // More menu screenshot.
    await page.locator('[data-testid="more-button"]').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-more.png` });

    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  features scenario: AR, sky, aircraft, POI target, pins, triangulation');
  }

  // Scenario 4: share link on load shows a pin.
  {
    const { context, page } = await openApp(browser, base, 'flat', { hash: '#p=46.51,8.01,Hello%20Peak' });
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('.toast', { hasText: 'Hello Peak' }).waitFor();
    await page.locator('[data-testid="locks-button"]').click();
    const item = await page.locator('[data-testid="lock-item"]').first().innerText();
    assert.match(item, /Hello Peak/);
    assert.match(item, /46\.51000, 8\.01000/);
    await context.close();
    console.log('ok  share link scenario');
  }
  // Scenario 4b: calibration card appears first, completes from figure-8 motion, Skip dismisses it.
  {
    const mobile = playwright.devices['iPhone 13'];
    const context = await browser.newContext({ ...mobile, geolocation: ORIGIN, permissions: ['geolocation', 'camera'] });
    await routeSynthetic(context, 'flat', []);
    await context.addInitScript(() => localStorage.setItem('point.hint.v1', '1'));
    const page = await context.newPage();
    await page.goto(`${base}?debug=1`);
    await page.locator('[data-testid="start-button"]').click();
    const card = page.locator('[data-testid="calibrate"]');
    await card.waitFor();
    assert.equal(await card.getAttribute('role'), 'dialog');
    assert.match(await card.innerText(), /Calibrate your compass/);
    assert.match(await card.innerText(), /figure-8/);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOT_DIR}/calib.png` });
    // Waving: sweep alpha/beta/gamma.
    await page.evaluate(async () => {
      for (let i = 0; i < 40; i++) {
        const t = (i / 40) * Math.PI * 2;
        window.dispatchEvent(Object.assign(new Event('deviceorientation'), { alpha: (i * 20) % 360, beta: 40 * Math.sin(t), gamma: 40 * Math.sin(2 * t), absolute: false }));
        await new Promise((r) => setTimeout(r, 20));
      }
    });
    await page.locator('.cal-title', { hasText: 'Compass ready' }).waitFor();
    await page.locator('[data-testid="cal-next"]:visible').waitFor();
    await page.screenshot({ path: `${SHOT_DIR}/calib-step2.png` });
    await page.locator('[data-testid="cal-next"]').click();
    assert.equal(await card.count(), 0, 'card dismissed after step 2');
    // Repeat visit: shorter copy; Skip dismisses immediately.
    await page.reload();
    await page.locator('[data-testid="start-button"]').click();
    await card.waitFor();
    assert.match(await card.innerText(), /Quick compass check/);
    await page.locator('[data-testid="cal-skip"]').click();
    assert.equal(await card.count(), 0, 'Skip dismisses card');
    await context.close();
    console.log('ok  calibration card scenario');
  }
  // Scenario 5: start screen + first-run hint (shown once).
  {
    const { context, page } = await openApp(browser, base, 'hint', { startShot: `${SHOT_DIR}/e2e-start.png` });
    await page.locator('[data-testid="hint"]').waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-hint.png` });
    await page.locator('[data-testid="hint"]').click();
    assert.equal(await page.locator('[data-testid="hint"]').count(), 0, 'hint dismissed');
    await page.reload();
    await page.locator('[data-testid="start-button"]').click();
    await page.locator('[data-testid="hud"]').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('[data-testid="hint"]').count(), 0, 'hint not shown again');
    await context.close();
    console.log('ok  start screen + hint scenario');
  }
  // Scenario 5b: GPS gives no altitude (as indoors): one "What floor are you on?" card; the answer sticks per spot.
  {
    const { context, page, errors } = await openApp(browser, base, 'flat', { query: '&floorask=600' });
    const card = page.locator('[data-testid="floor-prompt"]');
    await card.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await card.getAttribute('role'), 'dialog');
    assert.match(await card.innerText(), /What floor are you on\?/);
    assert.equal(await tc(page, 'floor-prompt-value'), 'Ground', 'starts at ground without building data');
    // More sheet tells the truth meanwhile.
    for (let i = 0; i < 3; i++) await page.locator('[data-testid="floor-prompt-up"]').click();
    assert.equal(await tc(page, 'floor-prompt-value'), 'Floor 3');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-floor-prompt.png` });
    await page.locator('[data-testid="floor-prompt-done"]').click();
    await card.waitFor({ state: 'detached', timeout: 3000 });
    await page.locator('.toast', { hasText: 'Floor 3 saved for this place' }).waitFor();
    await page.locator('[data-testid="more-button"]').click();
    assert.equal(await tc(page, 'more-height'), 'On floor 3 · 11 m up');
    assert.match(await page.locator('[data-testid="more-height"]').evaluate((e) => e.nextElementSibling.textContent), /^Floor you set/);
    assert.equal(await tc(page, 'more-floor'), '3');
    await page.locator('[data-testid="more-tech-toggle"]').click();
    const tech = await tc(page, 'more-tech');
    assert.match(tech, /GPS altitudenone from device/, 'tech: GPS altitude');
    assert.match(tech, /Height sourcefloor you set/, 'tech: height source');
    // Stepper takes effect immediately.
    await page.locator('[data-testid="more-floor-up"]').click();
    assert.equal(await tc(page, 'more-floor'), '4');
    const spots = await page.evaluate(() => JSON.parse(localStorage.getItem('point.floors.v1')));
    assert.equal(spots.length, 1);
    assert.equal(spots[0].floor, 4, 'floor remembered for this spot');
    await page.locator('[data-testid="more-close"]').click();
    // Back at the same spot with automatic floors: reused without asking.
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('point.settings.v1'));
      localStorage.setItem('point.settings.v1', JSON.stringify({ ...s, eyeHeightMode: 'auto' }));
      localStorage.removeItem('point.floors.active.v1');
    });
    await page.reload();
    await page.locator('[data-testid="start-button"]').click();
    await page.locator('.toast', { hasText: 'Using floor 4, as you set here before' }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(1500);
    assert.equal(await card.count(), 0, 'not asked again at a remembered spot');
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  floor prompt scenario');
  }
  // Scenario 6: capture gallery, horizon sheet and skyline overlay (ridge 3 km east).
  {
    const { context, page, errors } = await openApp(browser, base, 'ridge');
    await setRange(page, 'debug-heading', 90);
    await setRange(page, 'debug-pitch', 5);
    await page.waitForFunction(() => /terrain/.test(document.querySelector('[data-testid="hud-target"]').textContent));
    const nonEmpty = (sel) =>
      page.evaluate((q) => {
        const c = document.querySelector(q);
        if (!c || !c.width || !c.height) return 0;
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return n;
      }, sel);
    const openMore = async (id) => {
      await page.locator('[data-testid="more-button"]').click();
      await page.locator(`[data-testid="${id}"]`).click();
    };

    // Bottom row like iOS Camera: minimap · big shutter · sparkle.
    const sb = await page.locator('[data-testid="shutter"]').boundingBox();
    assert.ok(Math.abs(sb.width - 78) < 1 && Math.abs(sb.height - 78) < 1, `shutter is 78px (${sb.width})`);
    assert.ok(Math.abs(sb.x + sb.width / 2 - 195) < 1, 'shutter centred');
    assert.ok(sb.y + sb.height <= 844 && sb.y > 844 - 140, 'shutter at the bottom');
    const mm = await page.locator('.mini').boundingBox();
    const ask = await page.locator('[data-testid="identify-button"]').boundingBox();
    assert.ok(mm.x + mm.width < sb.x && ask.x > sb.x + sb.width, 'minimap left, sparkle right of the shutter');
    // Photo (capture) lives in the More sheet -> gallery.
    await openMore('more-photo');
    await page.locator('.toast', { hasText: 'Saved to gallery' }).waitFor({ timeout: 10000 });
    await openMore('more-gallery');
    await page.locator('.pt-cap-thumb img').first().waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.locator('.pt-cap-thumb').count(), 1, 'gallery has 1 item');
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-gallery.png` });
    await page.locator('.pt-cap-thumb').first().click();
    await page.locator('.pt-cap-full img').waitFor({ state: 'visible' });
    await page.locator('.pt-cap-sheet').getByRole('button', { name: 'Show on map' }).click();
    assert.equal(await page.locator('.pt-cap-sheet.pt-cap-open').count(), 0, 'gallery closed after Show on map');
    await page.locator('[data-testid="map-card"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="map-close"]').click();

    // Horizon sheet.
    await openMore('more-horizon');
    await page.locator('[data-testid="horizon-sheet"] .pt-hz-canvas').waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForTimeout(500);
    assert.ok((await nonEmpty('.pt-hz-canvas')) > 200, 'horizon strip drew pixels');
    assert.match(await page.locator('.pt-hz-text').innerText(), /Sun (sets|rises)|sunset/i, 'sunset text');
    assert.match(await text(page, 'hz-sunrise'), /Sun rises|sunrise/i, 'sunrise text');
    await page.locator('[data-testid="hz-span"]').click();
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-horizon.png` });
    await page.getByRole('button', { name: 'Done' }).last().click();

    // Skyline overlay: off by default, draws once enabled.
    assert.equal(await nonEmpty('.pt-hz-overlay'), 0, 'overlay empty while off');
    await openMore('settings-button');
    await page.locator('[data-testid="set-skyline"]').check();
    await page.getByRole('button', { name: 'Done' }).last().click();
    await page.waitForFunction(() => {
      const c = document.querySelector('.pt-hz-overlay');
      if (!c || c.hidden) return false;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true;
      return false;
    }, null, { timeout: 30000 });
    await page.screenshot({ path: `${SHOT_DIR}/e2e-skyline.png` });
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  capture + horizon scenario');
  }

  // Scenario 6: AI identify (opt-in button, consent, result card, set as target, rate-limit error).
  {
    const { context, page, errors } = await openApp(browser, base, 'flat', { settings: { aircraftProxy: 'https://proxy.test', aiIdentify: true } });
    await setRange(page, 'debug-heading', 0);
    await setRange(page, 'debug-pitch', 15);
    await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).waitFor({ state: 'visible', timeout: 15000 });
    const btn = page.locator('[data-testid="identify-button"]');
    assert.ok(await btn.isVisible(), 'identify button visible');
    const bb = await btn.boundingBox();
    const shutter = await page.locator('[data-testid="shutter"]').boundingBox();
    assert.ok(bb.x >= shutter.x + shutter.width, 'identify (sparkle) button right of the shutter');
    assert.ok(Math.abs(bb.height - 58) < 1 && Math.abs(bb.width - 58) < 1, 'sparkle button 58px round');
    await btn.click();
    await page.locator('.pt-id-consent').waitFor();
    await page.locator('.pt-id-consent .pt-id-primary').click();
    const card = page.locator('[data-testid="identify-card"]');
    await card.locator('.pt-id-title', { hasText: 'Testhorn' }).waitFor();
    assert.equal(identifyPosts.length, 1, 'one identify POST');
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOT_DIR}/e2e-identify.png` });
    await card.getByRole('button', { name: 'Set as target' }).click();
    await page.waitForFunction(() => /Testhorn/.test(document.querySelector('[data-testid="hud-target"]').textContent));
    assert.ok(await card.isHidden(), 'card closed after set as target');
    // Error path: 429 + Retry-After.
    identifyMode = 'rate-limit';
    await btn.click(); // consent remembered
    await card.locator('.pt-id-error').waitFor();
    assert.match(await card.locator('.pt-id-error').innerText(), /Too many requests.*7 s/, 'friendly rate-limit message');
    await card.getByRole('button', { name: 'Close' }).click();
    // Cancel during a delayed response returns to idle.
    identifyMode = 'delay';
    await btn.click();
    const cancelBtn = card.locator('[data-testid="identify-cancel"]');
    await cancelBtn.waitFor();
    assert.equal(await cancelBtn.getAttribute('aria-label'), 'Cancel identification');
    await cancelBtn.click();
    assert.ok(await card.isHidden(), 'card hidden after cancel');
    await page.waitForFunction(() => document.querySelector('[data-testid="identify-button"]').getAttribute('aria-busy') === 'false');
    identifyMode = 'ok';
    // Toggle off hides the button.
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('[data-testid="set-ai"]').uncheck();
    await page.getByRole('button', { name: 'Done' }).last().click();
    await page.waitForFunction(() => document.querySelector('[data-testid="identify-wrap"]').classList.contains('hidden'));
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  identify scenario');
  }

  // Scenario 6b: direct Gemini with the user's own key (no proxy): friendly empty state, key entry, mask, call, remove.
  {
    const proxyPostsBefore = identifyPosts.length;
    const { context, page, errors } = await openApp(browser, base, 'flat', { settings: { aiIdentify: true, identifyProvider: 'gemini-key' } });
    await setRange(page, 'debug-heading', 0);
    await setRange(page, 'debug-pitch', 15);
    await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).waitFor({ state: 'visible', timeout: 15000 });
    const btn = page.locator('[data-testid="identify-button"]');
    const card = page.locator('[data-testid="identify-card"]');
    await btn.click();
    await page.locator('.pt-id-consent .pt-id-primary').click();
    await card.locator('.pt-id-error').waitFor();
    assert.match(await card.locator('.pt-id-error').innerText(), /Add a Gemini key or proxy in Settings to use Identify/);
    assert.equal(geminiCalls.length, 0, 'no call without a key');
    await card.getByRole('button', { name: 'Close' }).click();
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('[data-testid="advanced-toggle"]').click();
    const keyInput = page.locator('[data-testid="set-gemini-key"]');
    assert.equal(await keyInput.getAttribute('type'), 'password');
    assert.match(await page.locator('[data-testid="gemini-key-warning"]').innerText(), /sent only to Google/);
    await keyInput.fill(E2E_FAKE_KEY);
    await keyInput.blur();
    const maskedText = await page.locator('[data-testid="gemini-key-masked"]').innerText();
    assert.ok(maskedText.includes('AIza') && !maskedText.includes(E2E_FAKE_KEY), `masked key: ${maskedText}`);
    assert.equal(await keyInput.inputValue(), '', 'key field cleared after save');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
    assert.equal((stored.match(/AIzaFAKE/g) ?? []).length, 1, 'key stored exactly once (own localStorage entry)');
    assert.ok(!(await page.evaluate(() => localStorage.getItem('point.settings.v1'))).includes('AIzaFAKE'), 'key not in settings blob');
    await page.getByRole('button', { name: 'Done' }).last().click();
    await btn.click();
    await card.locator('.pt-id-title', { hasText: 'Testhorn' }).waitFor();
    assert.equal(geminiCalls.length, 1, 'one direct Gemini call');
    assert.equal(geminiCalls[0].key, E2E_FAKE_KEY, 'key sent in x-goog-api-key header');
    assert.ok(!geminiCalls[0].url.includes('AIzaFAKE') && !geminiCalls[0].body.includes('AIzaFAKE'), 'key not in url/body');
    assert.ok(geminiCalls[0].url.includes('/gemini-3.8-flash:generateContent'), 'default model');
    assert.equal(identifyPosts.length, proxyPostsBefore, 'proxy untouched');
    await card.getByRole('button', { name: 'Close' }).click();
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="settings-button"]').click();
    if (!(await page.locator('[data-testid="gemini-key-clear"]').isVisible())) await page.locator('[data-testid="advanced-toggle"]').click();
    await page.locator('[data-testid="gemini-key-clear"]').click();
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some((k) => /gemini/i.test(k))), false, 'key removed');
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  identify direct-gemini scenario');
  }

  // Scenario 7: accessibility smoke (no axe-core offline: small in-page checker + dialog keyboard behaviour).
  {
    const { context, page, errors } = await openApp(browser, base, 'flat', { settings: { aircraftProxy: 'https://proxy.test', aiIdentify: true } });
    await setRange(page, 'debug-heading', 0);
    await setRange(page, 'debug-pitch', 15);
    await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en', '<html lang="en">');

    // Accessible name for every button / [role=button] / input; dialogs labelled by real text.
    const audit = () =>
      page.evaluate(() => {
        const textOf = (id) => (id ? document.getElementById(id)?.textContent?.trim() ?? '' : '');
        const nameOf = (e) => {
          const lb = (e.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(textOf).join(' ').trim();
          if (lb) return lb;
          const al = e.getAttribute('aria-label')?.trim();
          if (al) return al;
          if (e instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(e.type) && e.value) return e.value;
          const lab = e.labels ? [...e.labels].map((l) => l.textContent?.trim() ?? '').join(' ').trim() : '';
          if (lab) return lab;
          if (!(e instanceof HTMLInputElement)) {
            const t = e.textContent?.replace(/\s+/g, ' ').trim();
            if (t) return t;
          }
          return e.getAttribute('title')?.trim() ?? '';
        };
        const describe = (e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}.${String(e.className).split(' ')[0]}[${e.dataset.testid ?? ''}]`;
        const unnamed = [...document.querySelectorAll('button, [role="button"], input:not([type="hidden"]), select, textarea')].filter((e) => !nameOf(e)).map(describe);
        const dialogs = [...document.querySelectorAll('[role="dialog"]')];
        const badDialogs = dialogs
          .filter((d) => d.getClientRects().length > 0 && getComputedStyle(d).visibility !== 'hidden') // closed dialogs are display:none / visibility:hidden
          .filter((d) => d.getAttribute('aria-modal') === null || !textOf(d.getAttribute('aria-labelledby') ?? ''))
          .map(describe);
        const unlabelledClosed = dialogs.filter((d) => !d.getAttribute('aria-labelledby') && !d.getAttribute('aria-label')).map(describe);
        return { unnamed, badDialogs, unlabelledClosed, dialogCount: dialogs.length };
      });
    const clean = async (label) => {
      const r = await audit();
      assert.deepEqual(r.unnamed, [], `${label}: controls without accessible name`);
      assert.deepEqual(r.badDialogs, [], `${label}: visible dialogs need aria-modal and aria-labelledby resolving to text`);
      assert.deepEqual(r.unlabelledClosed, [], `${label}: every dialog has a label`);
      return r;
    };
    const baseline = await clean('main screen');
    assert.ok(baseline.dialogCount >= 5, `dialogs present in DOM (${baseline.dialogCount})`);
    for (const name of ['Show on map', 'What is that?', 'More', 'Save pin', 'Saved pins, 0']) {
      assert.ok(await page.getByRole('button', { name }).first().isVisible(), `named button: ${name}`);
    }
    assert.equal(await page.locator('[role="group"][aria-label="Labels in view"]').count(), 1, 'AR container labelled');
    assert.match((await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).getAttribute('aria-label')) ?? '', /^Testhorn, 5\.\d km, 2500 m$/, 'AR pill accessible name');
    assert.equal(await page.locator('[data-testid="hud-target-live"]').getAttribute('role'), 'status', 'target readout live region');

    // Tap targets: main-screen controls >= 44px.
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('.topbar button, .bottombar button, .alabel, .aclear')].map((b) => [b.getAttribute('aria-label') ?? b.textContent, b.getBoundingClientRect()]).filter(([, r]) => r.width > 0 && (r.width < 44 || r.height < 44)).map(([n]) => n));
    assert.deepEqual(small, [], 'main-screen tap targets >= 44px');
    assert.equal(await page.locator('[data-testid="facing"]').getAttribute('aria-hidden'), 'true', 'facing line is decorative (heading is in the More sheet)');

    // Each sheet: opens as a labelled modal dialog, focus moves in and stays in (Tab trap), Escape closes, focus returns.
    const sheets = [
      ['settings-button', 'Settings'],
      ['locks-button', 'Saved pins', true],
      ['more-horizon', 'Horizon & sunset'],
      ['more-gallery', 'Captures'],
      ['more-tri', 'Triangulate'],
    ];
    for (const [id, title, direct] of sheets) {
      const opener = direct ? page.locator(`[data-testid="${id}"]`) : page.locator('[data-testid="more-button"]');
      await opener.click();
      if (!direct) await page.locator(`[data-testid="${id}"]`).click();
      const dlg = page.getByRole('dialog', { name: title });
      await dlg.waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await dlg.getAttribute('aria-modal'), 'true', `${title}: aria-modal`);
      await clean(title);
      const inside = () => page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].some((d) => d.getClientRects().length > 0 && getComputedStyle(d).visibility !== 'hidden' && d.contains(document.activeElement)));
      assert.ok(await inside(), `${title}: focus moved into dialog`);
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press('Tab');
        assert.ok(await inside(), `${title}: focus trapped after ${i + 1} Tabs`);
      }
      await page.keyboard.press('Shift+Tab');
      assert.ok(await inside(), `${title}: focus trapped on Shift+Tab`);
      if (title === 'Settings') {
        const ow = await page.evaluate(() => getComputedStyle(document.activeElement).outlineWidth);
        assert.equal(ow, '2px', 'keyboard focus ring is 2px');
      }
      await page.keyboard.press('Escape');
      await dlg.waitFor({ state: 'hidden', timeout: 5000 });
      // Returns to the control that opened it ("More tools" for the menu items, the toolbar button otherwise).
      const focusedId = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
      assert.equal(focusedId, direct ? id : 'more-button', `${title}: focus restored to opener`);
    }

    // Map card: focus moves to its close button, Escape closes and returns focus to the minimap.
    await page.locator('[data-testid="minimap"]').click();
    await page.locator('[data-testid="map-card"]').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'map-close', 'map card: focus on close');
    await clean('map card');
    await page.keyboard.press('Escape');
    await page.locator('[data-testid="map-card"]').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'minimap', 'map card: focus restored');
    assert.equal(await page.locator('[data-testid="map-card"]').getAttribute('inert'), '', 'closed map card is inert');

    // AI identify: consent dialog (Escape = cancel, focus back to the button) and non-modal result card.
    const idBtn = page.locator('[data-testid="identify-button"]');
    await idBtn.click();
    const consent = page.getByRole('dialog', { name: 'Send data to your helper?' });
    await consent.waitFor({ state: 'visible' });
    await clean('consent');
    await page.keyboard.press('Escape');
    await consent.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'identify-button', 'consent: focus restored to ✨ button');
    await idBtn.click();
    await consent.waitFor({ state: 'visible' });
    await consent.getByRole('button', { name: 'Continue' }).click();
    const card = page.locator('[data-testid="identify-card"]');
    await card.locator('.pt-id-title').waitFor({ timeout: 15000 });
    assert.equal(await card.getAttribute('role'), 'dialog', 'identify card is a dialog');
    await clean('identify card');
    assert.ok(await page.evaluate(() => document.querySelector('[data-testid="identify-card"]').contains(document.activeElement)), 'focus moved into identify card');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'identify-button', 'identify card: focus restored');

    // Toast regions are created lazily with the first toast (the sheets above usually trigger one).
    if (await page.locator('.toasts').count()) {
      assert.equal(await page.locator('.toasts [role="status"][aria-live="polite"]').count(), 1, 'polite toast region');
      assert.equal(await page.locator('.toasts [role="alert"][aria-live="assertive"]').count(), 1, 'assertive toast region');
    }

    // Reduced motion: transitions/animations are neutralised and the figure-8 dot does not animate.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const dur = await page.evaluate(() => {
      const t = document.createElement('div');
      t.className = 'toast';
      document.body.append(t);
      const d = getComputedStyle(t).animationDuration;
      t.remove();
      return parseFloat(d);
    });
    assert.ok(dur < 0.01, `toast animation disabled under prefers-reduced-motion (${dur}s)`);

    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  a11y smoke scenario');
  }

  // Scenario 7b (area C audit): helper address validation, pin delete safety, corrupt storage, banners.
  {
    const { context, page, errors } = await openApp(browser, base, 'flat', { settings: { fov: 0, eyeHeight: -3, showPois: 'yes' } });
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('[data-testid="advanced-toggle"]').click();
    const inp = page.locator('[data-testid="set-air-proxy"]');
    await inp.fill('not a url at all ::');
    await inp.blur();
    assert.equal(await page.locator('[data-testid="set-air-proxy-error"]').isVisible(), true, 'junk helper address shows an error');
    await inp.fill('http://example.workers.dev/');
    await inp.blur();
    assert.equal(await inp.inputValue(), 'https://example.workers.dev', 'http:// upgraded, trailing slash dropped');
    assert.equal(await page.locator('[data-testid="set-air-proxy-error"]').isVisible(), false);
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('point.settings.v1')).aircraftProxy), 'https://example.workers.dev', 'normalised helper address persisted');
    await page.keyboard.press('Escape');
    // Pins: Delete all needs two taps; single delete offers Undo.
    await page.waitForTimeout(800); // let the debounced settings apply (it re-runs the estimate)
    await setRange(page, 'debug-pitch', -3);
    await page.waitForFunction(() => /about \d+ m away/.test(document.querySelector('[data-testid="hud-distance"]').textContent));
    await page.waitForTimeout(600);
    await page.locator('[data-testid="shutter"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('[data-testid="locks-button"]').click();
    await page.locator('[data-testid="pin-delete"]').click();
    await page.locator('.toast-action', { hasText: 'Undo' }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('[data-testid="pins-clear"]').click();
    assert.equal(await page.locator('[data-testid="lock-item"]').count(), 1, 'first tap on Delete all does not delete');
    await page.locator('[data-testid="pins-clear"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '0');
    assert.deepEqual(errors.filter((e) => !/Failed to load resource/i.test(e)), [], 'no errors with out-of-range stored settings');
    await context.close();
    console.log('ok  helper validation + pin safety scenario');
  }

  // Scenario 7c (audit round 2): AI setting respected everywhere, long label wraps at 320, aircraft count, settings clamp.
  {
    const before = identifyPosts.length;
    const { context, page, errors } = await openApp(browser, base, 'ridge', { settings: { v: 2, aiIdentify: false, showAircraft: true, aircraftProxy: 'https://proxy.test', fov: 9999, eyeHeight: -5 } });
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="more-sheet"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="more-identify"]').isVisible(), false, '"What\'s that?" hidden when the AI setting is off');
    assert.equal(await page.locator('[data-testid="identify-button"]').isVisible(), false, 'sparkle button hidden when the AI setting is off');
    await page
      .waitForFunction(() => /\d+ aircraft nearby|No aircraft nearby/.test(document.querySelector('[data-testid="more-aircraft"]').closest('label').innerText), null, { timeout: 15000 })
      .catch(async (e) => { throw new Error(`${e.message} label=${await page.locator('[data-testid="more-aircraft"]').evaluate((n) => n.closest('label').innerText)} toasts=${await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent))}`); });
    await page.evaluate(() => document.querySelector('[data-testid="more-identify"]').click()); // programmatic click must not run the AI
    await page.waitForTimeout(500);
    assert.equal(identifyPosts.length, before, 'no AI request while disabled');
    await page.locator('[data-testid="more-sheet"]').waitFor({ state: 'hidden' }); // the hidden tile's handler only closes the sheet
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="more-sheet"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('[data-testid="more-sheet"]').waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 320, height: 568 });
    await setRange(page, 'debug-heading', 90);
    await setRange(page, 'debug-pitch', 0);
    await page.waitForFunction(() => /km away/.test(document.querySelector('[data-testid="hud-distance"]').textContent));
    await page.evaluate(() => (document.querySelector('[data-testid="hud-name"]').textContent = 'Hochgebirgs-Schneehornspitze Nordgipfel der Alpen'));
    const r = await page.evaluate(() => {
      const l = document.querySelector('.alabel').getBoundingClientRect();
      const n = document.querySelector('[data-testid="hud-name"]');
      return { left: l.left, right: l.right, lines: Math.round(n.clientHeight / parseFloat(getComputedStyle(n).lineHeight)) };
    });
    assert.ok(r.left >= 8 && r.right <= 312, `label inside the 320 px screen: ${JSON.stringify(r)}`);
    assert.equal(r.lines, 2, 'a long name wraps to two lines');
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    assert.deepEqual(real, [], `no page errors: ${real}`);
    await context.close();
    console.log('ok  round 2 UI: AI setting, label wrap, aircraft count');
  }

  // Scenario 8: no WebGL -> map unavailable, camera-only, HUD still works.
  {
    const nogl = await playwright.chromium.launch({
      executablePath: CHROMIUM,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-webgl', '--disable-3d-apis'],
    });
    try {
      const { context, page, errors } = await openApp(nogl, base, 'ridge');
      await setRange(page, 'debug-heading', 90);
      await setRange(page, 'debug-pitch', 0);
      await page.waitForFunction(() => /^(about )?3(\.\d)? km away/.test(document.querySelector('[data-testid="hud-distance"]').textContent), null, { timeout: 15000 });
      assert.equal(await page.locator('.maplibregl-canvas').count(), 0, 'no map canvas');
      assert.ok(await page.locator('.mini.no-map').isVisible(), 'minimap shows a map icon instead');
      await page.locator('[data-testid="minimap"]').click();
      const msg = page.locator('[data-testid="map-unavailable"]');
      await msg.waitFor({ state: 'visible' });
      assert.match(await msg.innerText(), /Map unavailable on this device/);
      await page.screenshot({ path: `${SHOT_DIR}/e2e-nogl.png` });
      const real = errors.filter((e) => !/Failed to load resource|WebGL|GPU stall/i.test(e));
      assert.deepEqual(real, [], `no page errors: ${real}`);
      await context.close();
    } finally {
      await nogl.close();
    }
    console.log('ok  no-WebGL scenario');
  }

  // Scenario 9 (audit round 2): aircraft geometry/labels/backoff/visibility/off, identify robustness + privacy.
  {
    const geoid = await server.ssrLoadModule('/src/sensors/geoid.ts');
    const N = geoid.geoidUndulation(ORIGIN.latitude, ORIGIN.longitude);
    const FT = 0.3048;
    const mkPlane = (hex, flight, bearing, distM, mslM, extra = {}) => {
      const pt = offsetPoint(bearing, distM);
      return { hex, flight, lat: pt.lat, lon: pt.lon, alt_baro: Math.round(mslM / FT), alt_geom: Math.round((mslM + N) / FT), seen_pos: 0, ...extra };
    };
    const A = mkPlane('a00001', 'NEAR1', 20, 5000, 1000, { gs: 250, track: 90, t: 'A320', r: 'HB-AAA' });
    const B = mkPlane('a00002', 'FAR1', 20, 30000, 10000);
    const G = { ...mkPlane('a00003', 'GRND1', 20, 2000, 0), alt_baro: 'ground', alt_geom: undefined };
    let planes = [A, B, G];
    let helperStatus = 200;
    airHandler = (route, cors) =>
      helperStatus === 200
        ? route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify({ now: Date.now(), ac: planes }) })
        : route.fulfill({ status: helperStatus, headers: { ...cors, 'retry-after': '1' }, contentType: 'application/json', body: '{"error":"busy"}' });
    const EYE = 40;
    const { context, page, errors } = await openApp(browser, base, 'flat', { settings: { aircraftProxy: 'https://proxy.test', showAircraft: true, eyeHeightMode: 'manual', eyeHeight: EYE } });
    // Expected elevation (curvature+refraction as in src/geo/math): atan((alt - eye - d^2/2R*(1-k))/d).
    const expEl = (d, alt) => (Math.atan2(alt - EYE - ((d * d) / (2 * 6371008.8)) * (1 - 0.13), d) * 180) / Math.PI;
    const labelBottom = async (name) => {
      const loc = page.locator('.pt-air-label', { hasText: name });
      await loc.waitFor({ state: 'visible', timeout: 15000 });
      const b = await loc.boundingBox();
      return { x: b.x + b.width / 2, y: b.y + b.height };
    };
    const pane = await page.locator('.pane-camera').boundingBox();
    const cy = pane.y + pane.height / 2;
    // Measure the px/deg slope from two pitches, then read each aircraft's elevation off the screen.
    await setRange(page, 'debug-heading', 20);
    for (const [name, d, alt] of [['NEAR1', 5000, 1000], ['FAR1', 30000, 10000]]) {
      const want = expEl(d, alt);
      const p1 = Math.round(want * 2) / 2;
      await setRange(page, 'debug-pitch', p1);
      await page.waitForTimeout(400);
      const y1 = (await labelBottom(name)).y;
      await setRange(page, 'debug-pitch', p1 + 2);
      await page.waitForTimeout(400);
      const y2 = (await labelBottom(name)).y;
      const slope = (y2 - y1) / 2; // px per degree
      assert.ok(slope > 8 && slope < 30, `px/deg sane: ${slope}`);
      const measured = p1 + (cy - y1) / slope;
      assert.ok(Math.abs(measured - want) < 0.25, `${name} elevation on screen ${measured.toFixed(2)} vs hand ${want.toFixed(2)} (geoid N=${N.toFixed(1)} m would be ${(N / d * 57.3).toFixed(2)} deg off)`);
    }
    // Labels: callsign, "3,300 ft / 1000 m · 5.0 km"; ground traffic never drawn; card has speed/type.
    await setRange(page, 'debug-pitch', Math.round(expEl(5000, 1000) * 2) / 2);
    await page.waitForTimeout(400);
    const near = page.locator('.pt-air-label', { hasText: 'NEAR1' });
    assert.match(await near.innerText(), /NEAR1[\s\S]*3,300 ft \/ 1000 m · 5\.[01] km/, 'aircraft label format');
    assert.equal(await page.locator('.pt-air-label', { hasText: 'GRND1' }).count(), 0, 'ground traffic not drawn');
    await near.click();
    const card = page.locator('.pt-air-card');
    assert.match(await card.innerText(), /250 kt \/ 463 km\/h/, 'speed on card');
    assert.match(await card.innerText(), /A320/);
    await page.locator('.pt-air-close').click();
    // Many aircraft: capped label count.
    planes = Array.from({ length: 60 }, (_, i) => mkPlane(`b${String(i).padStart(5, '0')}`, `C${i}`, 10 + (i % 20), 3000 + i * 500, 1500 + i * 100));
    helperStatus = 200;
    await page.waitForFunction(() => document.querySelectorAll('.pt-air-label').length > 5, null, { timeout: 25000 });
    assert.ok((await page.locator('.pt-air-label:visible').count()) <= 25, 'at most 25 aircraft labels');
    planes = [A, B, G];
    // 429 -> backoff (>= ~10 s between helper calls) and recovery once the helper answers 200 again.
    helperStatus = 429;
    const n0 = airCalls.length;
    await page.waitForFunction((n) => true, n0);
    while (airCalls.length < n0 + 1) await page.waitForTimeout(200);
    const t429 = airCalls.at(-1);
    helperStatus = 200;
    while (airCalls.length < n0 + 2) await page.waitForTimeout(500);
    assert.ok(airCalls.at(-1) - t429 >= 9000, `backoff after 429 >= 9 s (was ${airCalls.at(-1) - t429} ms)`);
    await page.locator('.pt-air-label', { hasText: 'NEAR1' }).waitFor({ state: 'visible', timeout: 15000 });
    // Tab hidden -> polling paused; visible -> resumes.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(1500);
    const nh = airCalls.length;
    await page.waitForTimeout(13000);
    assert.equal(airCalls.length, nh, 'no polling while hidden');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction((n) => true, nh);
    for (let i = 0; i < 40 && airCalls.length === nh; i++) await page.waitForTimeout(250);
    assert.ok(airCalls.length > nh, 'polling resumes when visible');
    // Aircraft off -> no more network.
    await page.locator('[data-testid="more-button"]').click();
    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('[data-testid="set-aircraft"]').uncheck();
    await page.getByRole('button', { name: 'Done' }).last().click();
    await page.waitForTimeout(1500);
    const noff = airCalls.length;
    await page.waitForTimeout(13000);
    assert.equal(airCalls.length, noff, 'no network after turning aircraft off');
    assert.deepEqual(errors.filter((e) => !/Failed to load resource/i.test(e)), [], 'no page errors (aircraft)');
    await context.close();
    airHandler = null;
    console.log('ok  aircraft audit scenario (geoid-corrected elevation, labels, backoff, visibility, off)');
  }

  // Scenario 10 (audit round 2): identify robustness, privacy payload, provider-aware consent.
  {
    const { context, page, errors } = await openApp(browser, base, 'flat', { settings: { aircraftProxy: 'https://proxy.test', aiIdentify: true } });
    await setRange(page, 'debug-heading', 0);
    await setRange(page, 'debug-pitch', 15);
    await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).waitFor({ state: 'visible', timeout: 15000 });
    const btn = page.locator('[data-testid="identify-button"]');
    const card = page.locator('[data-testid="identify-card"]');
    identifyPosts.length = 0;
    await btn.click();
    await page.locator('.pt-id-consent .pt-id-primary').click();
    await card.locator('.pt-id-title', { hasText: 'Testhorn' }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('point.identify.consent')), '1:claude', 'consent stored per provider');
    const sent = JSON.parse(identifyPosts[0]).context;
    assert.ok(!('distanceM' in (sent.target ?? {})), 'no exact target distance sent');
    assert.ok(sent.pois.every((p) => p.distanceM % 50 === 0 && p.bearingDeg % 5 === 0), 'POI distance/bearing bucketed');
    assert.equal(sent.user.lat, Math.round(sent.user.lat * 1000) / 1000, 'user coarse');
    await card.getByRole('button', { name: 'Close' }).click();
    // Repeated taps while loading: one request only.
    identifyMode = 'delay';
    identifyPosts.length = 0;
    await page.evaluate(() => { const b = document.querySelector('[data-testid="identify-button"]'); b.click(); b.click(); b.click(); }); // rapid repeated taps
    await card.locator('[data-testid="identify-cancel"]').waitFor();
    await page.waitForTimeout(300);
    assert.equal(identifyPosts.length, 1, 'repeated taps send one request');
    await card.locator('[data-testid="identify-cancel"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="identify-button"]').getAttribute('aria-busy') === 'false');
    // Server error banner.
    identifyMode = 'http500';
    await btn.click();
    await card.locator('.pt-id-error').waitFor();
    assert.ok((await card.locator('.pt-id-error').innerText()).length > 3, '500 shows an error banner');
    await card.getByRole('button', { name: 'Close' }).click();
    // Offline banner, then recovery.
    identifyMode = 'offline'; // requests fail like a dropped connection (route.fulfill would mask setOffline)
    await btn.click();
    await card.locator('.pt-id-error').waitFor();
    assert.match(await card.locator('.pt-id-error').innerText(), /Could not reach|connection|offline|network/i, 'offline banner');
    identifyMode = 'ok';
    await card.getByRole('button', { name: 'Close' }).click();
    await btn.click();
    await card.locator('.pt-id-title', { hasText: 'Testhorn' }).waitFor();
    await card.getByRole('button', { name: 'Close' }).click();
    // Consent was for the helper: switching to Google asks again.
    await context.addInitScript(() => { // runs after openApp's settings init script on every load
      const s = JSON.parse(localStorage.getItem('point.settings.v1'));
      s.identifyProvider = 'gemini-key';
      localStorage.setItem('point.settings.v1', JSON.stringify(s));
    });
    await page.reload();
    await page.locator('[data-testid="start-button"]').click();
    await page.locator('[data-testid="hud"]').waitFor();
    await page.locator('[data-testid="identify-button"]').click();
    await page.locator('.pt-id-consent', { hasText: 'Google' }).waitFor({ timeout: 5000 });
    await page.locator('.pt-id-consent .pt-id-secondary').click();
    assert.deepEqual(errors.filter((e) => !/Failed to load resource/i.test(e)), [], 'no page errors (identify)');
    await context.close();
    console.log('ok  identify robustness + privacy + provider consent scenario');
  }

  console.log('e2e passed; screenshot:', SHOT);
} catch (e) {
  failed = true;
  console.error('e2e FAILED:', e);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
