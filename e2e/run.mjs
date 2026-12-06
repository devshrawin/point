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
const SHOT = '/tmp/claude-0/s/561237625876/scratchpad/e2e-main.png';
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

async function routeSynthetic(context, scenario, log) {
  await context.route(/tile\.openstreetmap\.org|elevation-tiles-prod|overpass-api\.de/, (route) => {
    const url = route.request().url();
    log.push(url);
    if (url.includes('tile.openstreetmap.org')) return route.fulfill({ contentType: 'image/png', body: blankTile });
    if (url.includes('overpass-api.de')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ elements: [] }) });
    }
    const m = url.match(/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/);
    return route.fulfill({
      contentType: 'image/png',
      headers: { 'access-control-allow-origin': '*' },
      body: terrariumTile(+m[1], +m[2], scenario),
    });
  });
}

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

async function openApp(browser, base, scenario, { shot = false } = {}) {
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
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${base}?debug=1`);
  await page.locator('[data-testid="start-screen"]').waitFor();
  await page.locator('[data-testid="start-button"]').click();
  await page.locator('[data-testid="hud"]').waitFor();
  return { context, page, errors, requests, shot };
}

// ---------- run ----------
const server = await createServer({ configFile: './vite.config.ts', server: { port: 5199, strictPort: true, host: '127.0.0.1' }, logLevel: 'warn' });
await server.listen();
const base = 'http://127.0.0.1:5199/';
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
    await page.waitForFunction(() => /^3\.0\d km · terrain/.test(document.querySelector('[data-testid="hud-target"]').textContent));
    assert.match(await text(page, 'hud-heading'), /^90° E$/);
    assert.match(await text(page, 'hud-pitch'), /^\+0\.0°$/);
    const target = await text(page, 'hud-target');
    const km = /^(\d+\.\d+) km · terrain · elev (\d+) m$/.exec(target);
    assert.ok(km, `target readout format: ${target}`);
    assert.ok(Math.abs(parseFloat(km[1]) - 3.0) < 0.15, `ridge distance ~3 km, got ${km[1]}`);

    await setRange(page, 'debug-pitch', 2.5);
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-pitch"]').textContent === '+2.5°');
    await setRange(page, 'debug-heading', 135);
    await page.waitForFunction(() => document.querySelector('[data-testid="hud-heading"]').textContent === '135° SE');
    // Back to the ridge heading for locking.
    await setRange(page, 'debug-heading', 90);
    await setRange(page, 'debug-pitch', 0);
    await page.waitForFunction(() => /^3\.\d+ km · terrain/.test(document.querySelector('[data-testid="hud-target"]').textContent));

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
    await page.waitForFunction(() => /^\d+ m · terrain/.test(document.querySelector('[data-testid="hud-target"]').textContent));
    const t = await text(page, 'hud-target');
    const m = /^(\d+) m · terrain/.exec(t);
    assert.ok(m, `flat target format: ${t}`);
    // 1.6 m eye height / tan(1 deg) = 91.7 m
    assert.ok(Math.abs(+m[1] - 92) <= 3, `flat distance ~92 m, got ${m[1]}`);

    await setRange(page, 'debug-pitch', 10);
    await page.waitForFunction(() => /No hit/.test(document.querySelector('[data-testid="hud-target"]').textContent));

    await page.locator('[data-testid="lock-button"]').click();
    assert.equal(await text(page, 'locks-count'), '0', 'cannot lock the sky');

    await page.locator('[data-testid="mode-toggle"]').click();
    await setRange(page, 'manual-slider', 500); // ~707 m
    await page.waitForFunction(() => /^7\d\d m · manual/.test(document.querySelector('[data-testid="hud-target"]').textContent));
    assert.match(await text(page, 'hud-target'), /^7\d\d m · manual$/);

    await page.locator('[data-testid="view-toggle"]').click();
    await page.locator('[data-testid="view-toggle"]').click();
    await context.close();
    console.log('ok  flat scenario:', t);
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
