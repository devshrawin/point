/** Canvas overlay: sun & moon markers, today's sun arc with hour ticks. */
import type { CameraPose } from '../../sensors/pose';
import { angleDiff, toDeg, toRad, type LatLon } from '../../geo/math';
import { moonIllumination, moonPosition, solarDayStartMs, sunPosition, sunTimes } from './astro';
import { sunPath, type PathPoint } from './path';
import { makeProjector, type ProjCamera } from './project';
import { ensureStyle } from './styles';

export type SkyPose = CameraPose & LatLon;
export type SkyCamera = ProjCamera;

export interface SkyLayer {
  update(pose: SkyPose, camera: SkyCamera, date: Date): void;
  setVisible(visible: boolean): void;
  destroy(): void;
}

const CSS = `
.pt-sky-canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2}
.pt-sky-canvas[hidden]{display:none}
`;

interface Tick {
  hour: number;
  az: number;
  alt: number;
}

interface DayCache {
  key: string;
  path: PathPoint[];
  ticks: Tick[];
  sunrise: Date | null;
  sunset: Date | null;
}

function buildDay(date: Date, lat: number, lon: number): DayCache {
  const path = sunPath(date, lat, lon);
  const start = solarDayStartMs(date, lon);
  const ticks: Tick[] = [];
  const t = new Date(start);
  t.setMinutes(0, 0, 0);
  for (let ms = t.getTime(); ms <= start + 86_400_000; ms += 3_600_000) {
    if (ms < start) continue;
    const d = new Date(ms);
    const p = sunPosition(d, lat, lon);
    if (p.altitude > -1) ticks.push({ hour: d.getHours(), az: p.azimuth, alt: p.altitude });
  }
  const times = sunTimes(date, lat, lon);
  return { key: '', path, ticks, sunrise: times.sunrise, sunset: times.sunset };
}

/** Text with the soft dark halo the AR tags use (readable on bright sky, no box). */
function shadowText(c: CanvasRenderingContext2D, text: string, x: number, y: number, color: string): void {
  c.save();
  c.fillStyle = color;
  c.shadowColor = 'rgba(0,0,0,0.55)';
  c.shadowBlur = 5;
  c.shadowOffsetY = 1;
  c.fillText(text, x, y);
  c.shadowBlur = 2;
  c.shadowOffsetY = 0;
  c.fillText(text, x, y);
  c.restore();
}

/**
 * Screen angle (radians, canvas convention: 0 = +x, clockwise since y points down) of the direction from
 * the moon towards the sun, i.e. where the lit limb faces. Accounts for latitude, time of day and phone
 * roll (the "waxing = lit on the right" rule only holds for a northern-hemisphere moon high in the south).
 * Returns null when it cannot be projected.
 */
export function brightLimbAngle(
  proj: (az: number, alt: number) => { x: number; y: number; inFront: boolean },
  moon: { az: number; alt: number },
  sun: { az: number; alt: number },
): number | null {
  const vec = (az: number, alt: number): [number, number, number] => {
    const a = toRad(az);
    const e = toRad(alt);
    return [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)];
  };
  const m = vec(moon.az, moon.alt);
  const s = vec(sun.az, sun.alt);
  const d = m[0] * s[0] + m[1] * s[1] + m[2] * s[2];
  const t: [number, number, number] = [s[0] - d * m[0], s[1] - d * m[1], s[2] - d * m[2]];
  const tl = Math.hypot(t[0], t[1], t[2]);
  if (tl < 1e-6) return null; // new / full moon: direction undefined
  const eps = toRad(1);
  const q: [number, number, number] = [0, 1, 2].map((i) => m[i]! * Math.cos(eps) + (t[i]! / tl) * Math.sin(eps)) as [number, number, number];
  const p0 = proj(moon.az, moon.alt);
  const p1 = proj(toDeg(Math.atan2(q[0], q[1])), toDeg(Math.asin(Math.max(-1, Math.min(1, q[2])))));
  if (!p0.inFront || !p1.inFront) return null;
  return Math.atan2(p1.y - p0.y, p1.x - p0.x);
}

export function createSkyLayer(container: HTMLElement): SkyLayer {
  ensureStyle('pt-sky-style', CSS);
  const canvas = document.createElement('canvas');
  canvas.className = 'pt-sky-canvas';
  container.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  let cache: DayCache | null = null;
  let drawnKey = '';
  let bodies: { sec: number; lat: number; lon: number; sun: ReturnType<typeof sunPosition>; moon: ReturnType<typeof moonPosition>; ill: ReturnType<typeof moonIllumination> } | null = null;

  const resize = (w: number, h: number): void => {
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  function edgeArrow(c: CanvasRenderingContext2D, cam: SkyCamera, pose: SkyPose, az: number, alt: number, color: string): void {
    const dx = angleDiff(az, pose.heading);
    const dy = alt - pose.pitch;
    const ang = Math.atan2(-dy, dx);
    const cx = cam.width / 2;
    const cy = cam.height / 2;
    const m = 18;
    const s = Math.min((cx - m) / Math.max(1e-6, Math.abs(Math.cos(ang))), (cy - m) / Math.max(1e-6, Math.abs(Math.sin(ang))));
    const x = cx + Math.cos(ang) * s;
    const y = cy + Math.sin(ang) * s;
    c.save();
    c.translate(x, y);
    c.rotate(ang);
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(8, 0);
    c.lineTo(-6, -6);
    c.lineTo(-6, 6);
    c.closePath();
    c.fill();
    c.restore();
  }

  function drawMoon(c: CanvasRenderingContext2D, x: number, y: number, fraction: number, waxing: boolean, dim: boolean, limb: number | null): void {
    const r = 11;
    c.save();
    c.globalAlpha = dim ? 0.45 : 1;
    c.translate(x, y);
    // The lit side is drawn towards +x: rotate it to face the sun (fallback: northern-hemisphere rule).
    if (limb !== null) c.rotate(limb);
    else if (!waxing) c.scale(-1, 1);
    c.fillStyle = 'rgba(40,48,70,0.85)';
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.fill();
    const k = 1 - 2 * fraction; // terminator offset, right positive
    c.fillStyle = '#eef2ff';
    c.beginPath();
    c.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
    c.ellipse(0, 0, Math.max(0.01, Math.abs(k) * r), r, 0, Math.PI / 2, -Math.PI / 2, k > 0);
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.8)';
    c.lineWidth = 1.5;
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  return {
    update(pose, camera, date) {
      if (!ctx) return;
      // Nothing to redraw while the view hasn't moved (sun/moon move ~0.004 deg/s, so 5 s is invisible).
      const sec = Math.floor(date.getTime() / 5000);
      const dpr = window.devicePixelRatio || 1;
      const q = (v: number): number => Math.round(v * 50);
      const drawKey = `${q(pose.heading)}|${q(pose.pitch)}|${q(pose.roll)}|${pose.lat}|${pose.lon}|${camera.width}|${camera.height}|${camera.hfovDeg}|${dpr}|${sec}`;
      if (drawKey === drawnKey) return;
      drawnKey = drawKey;
      resize(camera.width, camera.height);
      ctx.clearRect(0, 0, camera.width, camera.height);

      const key = `${solarDayStartMs(date, pose.lon)}|${pose.lat.toFixed(2)}|${pose.lon.toFixed(2)}`;
      if (!cache || cache.key !== key) {
        cache = buildDay(date, pose.lat, pose.lon);
        cache.key = key;
      }
      const proj = makeProjector(pose, camera);

      // Sun arc: split into runs of consecutive in-front points above the horizon.
      ctx.save();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(255,236,170,0.55)';
      ctx.setLineDash([2, 6]);
      ctx.lineCap = 'round';
      let pen = false;
      ctx.beginPath();
      for (const pt of cache.path) {
        const s = pt.alt > -1 ? proj(pt.az, pt.alt) : null;
        if (!s || !s.inFront || Math.abs(s.x) > 4000 || Math.abs(s.y) > 4000) {
          pen = false;
          continue;
        }
        if (pen) ctx.lineTo(s.x, s.y);
        else ctx.moveTo(s.x, s.y);
        pen = true;
      }
      ctx.stroke();
      ctx.restore();

      // Hour ticks.
      ctx.font = '500 10px -apple-system, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const t of cache.ticks) {
        const s = proj(t.az, t.alt);
        if (!s.onScreen) continue;
        ctx.fillStyle = 'rgba(255,240,200,0.7)';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 2, 0, Math.PI * 2);
        ctx.fill();
        shadowText(ctx, String(t.hour).padStart(2, '0'), s.x, s.y - 10, 'rgba(255,255,255,0.7)');
      }

      // Sun marker.
      if (!bodies || bodies.sec !== sec || bodies.lat !== pose.lat || bodies.lon !== pose.lon) {
        bodies = { sec, lat: pose.lat, lon: pose.lon, sun: sunPosition(date, pose.lat, pose.lon), moon: moonPosition(date, pose.lat, pose.lon), ill: moonIllumination(date) };
      }
      const sun = bodies.sun;
      const ss = proj(sun.azimuth, sun.altitude);
      const sunDim = sun.altitude < -0.8;
      if (ss.onScreen) {
        ctx.save();
        ctx.globalAlpha = sunDim ? 0.45 : 1;
        const g = ctx.createRadialGradient(ss.x, ss.y, 4, ss.x, ss.y, 34);
        g.addColorStop(0, 'rgba(255,251,233,0.85)');
        g.addColorStop(0.35, 'rgba(255,241,204,0.35)');
        g.addColorStop(1, 'rgba(255,233,196,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(ss.x, ss.y, 34, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(ss.x, ss.y, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        // Faint tag under the sun, same style as the place tags: "☀︎ Sets 16:52".
        const next = sun.altitude > -0.8 ? cache.sunset : cache.sunrise;
        if (next && next.getTime() > date.getTime()) {
          const hm = `${String(next.getHours()).padStart(2, '0')}:${String(next.getMinutes()).padStart(2, '0')}`;
          ctx.font = '600 12px -apple-system, system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          shadowText(ctx, `☀︎ ${sun.altitude > -0.8 ? 'Sets' : 'Rises'} ${hm}`, ss.x, ss.y + 22, 'rgba(255,255,255,0.88)');
          ctx.textBaseline = 'middle';
        }
      } else {
        edgeArrow(ctx, camera, pose, sun.azimuth, sun.altitude, 'rgba(255,210,60,0.9)');
      }

      // Moon marker.
      const moon = bodies.moon;
      const ms = proj(moon.azimuth, moon.altitude);
      if (ms.onScreen) {
        const ill = bodies.ill;
        const limb = brightLimbAngle(proj, { az: moon.azimuth, alt: moon.altitude }, { az: sun.azimuth, alt: sun.altitude });
        drawMoon(ctx, ms.x, ms.y, ill.fraction, ill.waxing, moon.altitude < -0.8, limb);
      } else if (moon.altitude > 0) {
        edgeArrow(ctx, camera, pose, moon.azimuth, moon.altitude, 'rgba(220,230,255,0.9)');
      }
    },
    setVisible(v) {
      canvas.hidden = !v;
    },
    destroy() {
      canvas.remove();
      cache = null;
    },
  };
}
