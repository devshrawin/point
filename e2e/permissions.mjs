// Permission-flow e2e: camera denied / busy, location denied, motion denied, all granted, then "grant later + Reload".
// Usage: E2E_PORT=5505 node e2e/permissions.mjs   (also run from e2e/run.mjs's sibling: `npm run e2e` does not include it)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

process.env.POINT_NO_SSL = '1';
const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}
const { createServer } = await import('vite');
const CHROMIUM = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const SHOT_DIR = process.env.E2E_PERM_SHOT_DIR ?? '/tmp/claude-0/s/561237625876/scratchpad/r2sens';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const ORIGIN = { latitude: 46.5, longitude: 8.0 };

const server = await createServer({ configFile: './vite.config.ts', server: { port: Number(process.env.E2E_PORT ?? 5505), strictPort: true, host: '127.0.0.1' }, logLevel: 'warn' });
await server.listen();
const base = `http://127.0.0.1:${process.env.E2E_PORT ?? 5505}/`;
const browser = await playwright.chromium.launch({
  executablePath: CHROMIUM,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});

/** Mocks are driven from localStorage so "grant later, then Reload" can flip them without re-creating the page. */
const MOCKS = () => {
  const cam = localStorage.getItem('mock.cam'); // 'denied' | 'busy' | null
  if (cam) {
    const name = cam === 'denied' ? 'NotAllowedError' : 'NotReadableError';
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('mock', name));
  }
  const motion = localStorage.getItem('mock.motion'); // 'denied' | 'granted' | null
  if (motion) {
    // eslint-disable-next-line no-undef
    DeviceOrientationEvent.requestPermission = () => Promise.resolve(motion);
  }
  if (localStorage.getItem('mock.insecure')) Object.defineProperty(window, 'isSecureContext', { value: false });
};

async function newCase({ geo = true, size = { width: 390, height: 844 } } = {}) {
  const context = await browser.newContext({
    viewport: size,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    geolocation: ORIGIN,
    permissions: geo ? ['geolocation', 'camera'] : ['camera'],
  });
  await context.route(/tile\.openstreetmap\.org|elevation-tiles-prod|overpass-api\.de|api\.adsb\.lol/, (r) => r.abort());
  await context.addInitScript(() => localStorage.setItem('point.hint.v1', '1'));
  await context.addInitScript(MOCKS);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { context, page, errors };
}
const set = (page, k, v) => page.evaluate(([a, b]) => (b === null ? localStorage.removeItem(a) : localStorage.setItem(a, b)), [k, v]);
const open = async (page) => {
  await page.goto(`${base}?nocal=1`);
  await page.locator('[data-testid="start-screen"]').waitFor();
};
const start = async (page) => {
  await page.locator('[data-testid="start-button"]').click();
  await page.locator('[data-testid="hud"]').waitFor();
};
const shot = (page, name) => page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
const visible = (page, id) => page.locator(`[data-testid="${id}"]`).isVisible();

let failed = false;
try {
  // 1. All granted: no banners, camera playing.
  {
    const { context, page, errors } = await newCase();
    await open(page);
    await set(page, 'mock.motion', 'granted');
    await page.reload();
    await shot(page, '00-start');
    await start(page);
    await page.waitForTimeout(1500);
    for (const id of ['banner-camera', 'banner-geo', 'motion-denied']) assert.equal(await visible(page, id), false, `${id} hidden when all granted`);
    assert.ok(await page.evaluate(() => !!document.querySelector('video.camera')?.srcObject), 'camera stream attached');
    await shot(page, '01-all-granted');
    assert.deepEqual(errors, [], `page errors: ${errors}`);
    await context.close();
    console.log('ok  all granted');
  }

  // 2. Camera denied -> banner with Reload; grant later -> reload -> works.
  for (const [mode, re, shotName] of [['denied', /Camera permission denied/, '02-camera-denied'], ['busy', /busy or unavailable/, '03-camera-busy']]) {
    const { context, page } = await newCase();
    await open(page);
    await set(page, 'mock.cam', mode);
    await page.reload();
    await start(page);
    await page.locator('[data-testid="banner-camera"]').waitFor();
    assert.match(await page.locator('[data-testid="banner-camera"]').innerText(), re);
    await shot(page, shotName);
    await set(page, 'mock.cam', null); // user fixes it in settings / closes the other app
    await page.locator('[data-testid="banner-camera-reload"]').click();
    await start(page);
    await page.waitForFunction(() => !!document.querySelector('video.camera')?.srcObject, null, { timeout: 8000 });
    assert.equal(await visible(page, 'banner-camera'), false, `camera ${mode}: banner gone after granting + reload`);
    await context.close();
    console.log(`ok  camera ${mode} + reload`);
  }

  // 3. Location denied (browser-level) -> banner; grant -> reload -> fix arrives.
  {
    const { context, page } = await newCase({ geo: false });
    await open(page);
    await start(page);
    await page.locator('[data-testid="banner-geo"]').waitFor({ timeout: 8000 });
    assert.match(await page.locator('[data-testid="banner-geo"]').innerText(), /Location is blocked/);
    await shot(page, '04-location-denied');
    await context.grantPermissions(['geolocation', 'camera']);
    await page.locator('[data-testid="banner-geo-reload"]').click();
    await start(page);
    await page.waitForTimeout(2500);
    assert.equal(await visible(page, 'banner-geo'), false, 'geo banner gone after granting + reload');
    await context.close();
    console.log('ok  location denied + reload');
  }

  // 4. Motion denied -> banner with Reload + manual controls; granted after reload.
  {
    const { context, page } = await newCase();
    await open(page);
    await set(page, 'mock.motion', 'denied');
    await page.reload();
    await start(page);
    await page.locator('[data-testid="motion-denied"]').waitFor();
    assert.ok(await visible(page, 'motion-reload'), 'Reload offered');
    assert.ok(await visible(page, 'manual-controls'), 'manual controls offered');
    await shot(page, '05-motion-denied');
    await set(page, 'mock.motion', 'granted');
    await page.locator('[data-testid="motion-reload"]').click({ noWaitAfter: true });
    await page.locator('[data-testid="start-screen"]').waitFor();
    await start(page);
    assert.equal(await visible(page, 'motion-denied'), false, 'motion banner gone after granting + reload');
    await context.close();
    console.log('ok  motion denied + reload');
  }

  // 5. Everything denied at once: all three banners stack and stay usable (screenshot to check overlap).
  {
    const { context, page } = await newCase({ geo: false });
    await open(page);
    await set(page, 'mock.cam', 'denied');
    await set(page, 'mock.motion', 'denied');
    await page.reload();
    await start(page);
    await page.locator('[data-testid="banner-geo"]').waitFor({ timeout: 8000 });
    await shot(page, '06-all-denied');
    await page.locator('[data-testid="banner-camera"]').waitFor();
    await page.locator('[data-testid="motion-denied"]').waitFor();
    const boxes = await page.evaluate(() => [...document.querySelectorAll('.banner')].map((b) => { const r = b.getBoundingClientRect(); return { id: b.dataset.testid ?? '', top: r.top, bottom: r.bottom }; }));
    assert.ok(boxes.length >= 3, `three banners: ${JSON.stringify(boxes)}`);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(boxes[i].bottom <= boxes[j].top + 0.5 || boxes[j].bottom <= boxes[i].top + 0.5, `banners ${boxes[i].id} and ${boxes[j].id} overlap`);
    // A toast shown now sits below the banner column.
    await page.evaluate(() => document.documentElement.style.getPropertyValue('--banners-h'));
    const hv = await page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue('--banners-h')));
    assert.ok(hv > 100, `--banners-h published: ${hv}`);
    await context.close();
    console.log('ok  all denied');
  }

  // 6. Start screen states: insecure context, small and large phones.
  {
    const { context, page } = await newCase();
    await open(page);
    await set(page, 'mock.insecure', '1');
    await page.reload();
    assert.ok(await visible(page, 'warn-insecure'), 'insecure warning shown');
    assert.equal(await page.locator('[data-testid="start-button"]').isDisabled(), true, 'Start disabled when insecure');
    await shot(page, '07-insecure');
    await context.close();
    for (const [w, h] of [[320, 568], [430, 932]]) {
      const c = await newCase({ size: { width: w, height: h } });
      await open(c.page);
      const overflow = await c.page.evaluate(() => { const s = document.querySelector('.start'); return s.scrollHeight - s.clientHeight; });
      await shot(c.page, `08-start-${w}x${h}`);
      console.log(`    start ${w}x${h}: vertical overflow ${overflow}px`);
      const box = await c.page.locator('[data-testid="start-button"]').boundingBox();
      assert.ok(box.y + box.height <= h, `Start button visible without scrolling at ${w}x${h}`);
      await c.context.close();
    }
    console.log('ok  start screen states');
  }
  console.log('permissions e2e passed; screenshots in', SHOT_DIR);
} catch (e) {
  failed = true;
  console.error('permissions e2e FAILED:', e);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
