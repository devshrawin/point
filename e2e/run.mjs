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
const SHOT_DIR = '/tmp/claude-0/s/561237625876/scratchpad';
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
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: h });
      identifyPosts.push(route.request().postData() ?? '');
      if (identifyMode === 'delay') await new Promise((r) => setTimeout(r, 4000));
      if (identifyMode === 'rate-limit') {
        return route.fulfill({ status: 429, headers: { ...h, 'retry-after': '7' }, contentType: 'application/json', body: JSON.stringify({ error: 'rate limited' }) });
      }
      return route.fulfill({ contentType: 'application/json', headers: h, body: JSON.stringify(IDENTIFY_MOCK) });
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
const distWait = (re) => () => re.test(document.querySelector('[data-testid="hud-distance"]').textContent);
const openDetails = async (page) => {
  const t = page.locator('[data-testid="hud-details-toggle"]');
  if ((await t.getAttribute('aria-expanded')) !== 'true') await t.click();
};

async function openApp(browser, base, scenario, { shot = false, hash = '', settings = null, startShot = null } = {}) {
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
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${base}?debug=1${scenario === 'calib' ? '' : '&nocal=1'}${hash}`);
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
    await page.waitForFunction(() => /^3\.0 km away$/.test(document.querySelector('[data-testid="hud-distance"]').textContent));
    // Technical readouts are collapsed by default and the choice is remembered.
    assert.equal(await page.locator('[data-testid="hud-details"]').isVisible(), false, 'details collapsed by default');
    await openDetails(page);
    assert.match(await text(page, 'hud-heading'), /^90° E$/);
    assert.match(await text(page, 'hud-pitch'), /^\+0\.0°$/);
    const target = `${await distText(page)} · ${await text(page, 'hud-name')} · ${await text(page, 'hud-confidence')}`;
    const km = /^(\d+\.\d) km away · Hill or mountain · (Pretty sure|Rough guess)$/.exec(target);
    assert.ok(km, `target readout format: ${target}`);
    assert.ok(Math.abs(parseFloat(km[1]) - 3.0) < 0.15, `ridge distance ~3 km, got ${km[1]}`);
    assert.match(await text(page, 'hud-elev'), /^\d+ m$/, 'ground height in details');

    await setRange(page, 'debug-pitch', 2.5);
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-pitch"]').textContent === '+2.5°');
    await setRange(page, 'debug-heading', 135);
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-heading"]').textContent === '135° SE');
    // Back to the ridge heading for locking.
    await setRange(page, 'debug-heading', 90);
    await setRange(page, 'debug-pitch', 0);
    await page.waitForFunction(() => /^3\.\d km away$/.test(document.querySelector('[data-testid="hud-distance"]').textContent));

    assert.equal(await text(page, 'locks-count'), '0');
    await page.locator('[data-testid="lock-button"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('[data-testid="locks-button"]').click();
    assert.equal(await page.locator('[data-testid="lock-item"]').count(), 1, 'lock listed');
    await page.getByRole('button', { name: 'Done' }).last().click();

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
    // 1.6 m eye height / tan(1 deg) = 91.7 m
    assert.ok(Math.abs(+m[1] - 92) <= 3, `flat distance ~92 m, got ${m[1]}`);

    await setRange(page, 'debug-pitch', 10);
    await page.waitForFunction(() => /Too much sky/.test(document.querySelector('[data-testid="hud-status"]').textContent));
    assert.equal(await page.locator('[data-testid="show-on-map"]').isDisabled(), true, 'no answer, nothing to show on the map');

    await page.locator('[data-testid="lock-button"]').click();
    assert.equal(await text(page, 'locks-count'), '0', 'cannot lock the sky');

    await openDetails(page);
    await page.locator('[data-testid="mode-toggle"]').click();
    await setRange(page, 'manual-slider', 500); // ~707 m
    await page.waitForFunction(() => /^about 7\d\d m away$/.test(document.querySelector('[data-testid="hud-distance"]').textContent));
    assert.equal(await text(page, 'hud-name'), 'Your distance');

    await page.locator('[data-testid="view-toggle"]').click();
    await page.locator('[data-testid="view-toggle"]').click();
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
    assert.equal(await page.locator('[data-testid="air-attrib"]').isVisible(), false, 'attribution hidden when off');
    await page.locator('[data-testid="set-aircraft"]').check();
    await closeSheet();
    const plane = page.locator('.pt-air-label', { hasText: 'TST123' });
    await plane.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await text(page, 'air-attrib'), /Aircraft data: adsb\.lol \(ODbL\)/, 'aircraft attribution');
    await page.waitForTimeout(600);
    for (const r of await page.locator('.pt-air-edge b').evaluateAll((ns) => ns.filter((n) => n.offsetParent).map((n) => n.getBoundingClientRect().toJSON()))) {
      assert.ok(r.left >= 0 && r.right <= 390, `edge label inside pane: ${JSON.stringify(r)}`);
    }
    await page.screenshot({ path: `${SHOT_DIR}/e2e-ar.png` });
    await plane.click();
    assert.ok(await page.locator('.pt-air-card', { hasText: 'A320' }).isVisible(), 'aircraft detail card');
    await page.locator('.pt-air-close').click();

    // Tap POI label -> target.
    await pill.click();
    await page.waitForFunction(() => /^Testhorn$/.test(document.querySelector('[data-testid="hud-name"]').textContent));
    assert.match(await distText(page), /^5\.0 km away$/);
    assert.equal(await text(page, 'hud-confidence'), 'Pretty sure');
    await page.locator('[data-testid="poi-lock"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="locks-count"]').textContent === '1');
    await page.locator('[data-testid="poi-clear"]').click();
    await page.waitForFunction(() => !/Testhorn/.test(document.querySelector('[data-testid="hud-name"]').textContent));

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
    const mb = await page.locator('.maplibregl-canvas').boundingBox();
    const before = await text(page, 'debug-pos');
    await page.mouse.click(mb.x + mb.width / 2, mb.y + 14);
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

    // Capture -> gallery.
    const shutter = page.locator('.pt-cap-shutter');
    const sb = await shutter.boundingBox();
    assert.ok(Math.abs(sb.width - 64) < 1 && Math.abs(sb.height - 64) < 1, 'shutter is 64px');
    const readout = await page.locator('.target-readout').boundingBox();
    assert.ok(sb.y + sb.height <= readout.y + 1, 'shutter above the readout');
    await shutter.click();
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
    const shutter = await page.locator('.pt-cap-shutter').boundingBox();
    assert.ok(bb.x + bb.width <= shutter.x, 'identify button left of shutter');
    assert.ok(Math.abs(bb.height - 56) < 1, 'identify button 56px tall');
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
    for (const name of ['Show on map', 'Capture snapshot', 'What is that?', 'More tools', 'Save pin']) {
      assert.ok(await page.getByRole('button', { name }).first().isVisible(), `named button: ${name}`);
    }
    assert.equal(await page.locator('[role="group"][aria-label="Labels in view"]').count(), 1, 'AR container labelled');
    assert.match((await page.locator('.pt-ar-pill', { hasText: 'Testhorn' }).getAttribute('aria-label')) ?? '', /^Testhorn, 5\.\d km, 2500 m$/, 'AR pill accessible name');
    assert.equal(await page.locator('[data-testid="hud-target-live"]').getAttribute('role'), 'status', 'target readout live region');

    // Tap targets: toolbar controls >= 44px.
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('.toolbar-row .btn, .pt-cap-shutter, .pt-id-btn, .hc-primary, .hc-details .disc-toggle')].map((b) => [b.getAttribute('aria-label') ?? b.textContent, b.getBoundingClientRect()]).filter(([, r]) => r.width < 44 || r.height < 44).map(([n]) => n));
    assert.deepEqual(small, [], 'toolbar tap targets >= 44px');

    // Each sheet: opens as a labelled modal dialog, focus moves in and stays in (Tab trap), Escape closes, focus returns.
    const sheets = [
      ['settings-button', 'Settings'],
      ['locks-button', 'Locked pins', true],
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

    // AI identify: consent dialog (Escape = cancel, focus back to the button) and non-modal result card.
    const idBtn = page.locator('[data-testid="identify-button"]');
    await idBtn.click();
    const consent = page.getByRole('dialog', { name: 'Send data to AI proxy?' });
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
      await page.waitForFunction(() => /^3\.\d km away/.test(document.querySelector('[data-testid="hud-distance"]').textContent), null, { timeout: 15000 });
      assert.equal(await page.locator('.maplibregl-canvas').count(), 0, 'no map canvas');
      await page.locator('[data-testid="view-toggle"]').click(); // camera -> split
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

  console.log('e2e passed; screenshot:', SHOT);
} catch (e) {
  failed = true;
  console.error('e2e FAILED:', e);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
