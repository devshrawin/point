/** Draws the computed terrain skyline over the camera view (calibration aid for heading). */
import { toRad } from '../../geo/math';
import type { HorizonProfile } from './profile';
import { horizonAlt } from './query';

export interface OverlayPose {
  heading: number;
  pitch: number;
  /** Degrees, right edge up = positive (as in sensors/pose.ts). */
  roll: number;
}

export interface OverlayCamera {
  /** Horizontal FOV across `width`, degrees. */
  hfovDeg: number;
  /** Viewport size, CSS px. */
  width: number;
  height: number;
}

export interface HorizonOverlay {
  update(pose: OverlayPose, camera: OverlayCamera, horizon: HorizonProfile): void;
  setVisible(visible: boolean): void;
  destroy(): void;
}

/** Pinhole projection of (az, alt) to screen px; null when behind the camera. */
export function makeScreenProjector(pose: OverlayPose, cam: OverlayCamera): (az: number, alt: number) => { x: number; y: number } | null {
  const h = toRad(pose.heading);
  const p = toRad(pose.pitch);
  const r = toRad(pose.roll);
  // East/north/up basis.
  const fwd = [Math.sin(h) * Math.cos(p), Math.cos(h) * Math.cos(p), Math.sin(p)];
  const right0 = [Math.cos(h), -Math.sin(h), 0];
  const up0 = [-Math.sin(h) * Math.sin(p), -Math.cos(h) * Math.sin(p), Math.cos(p)];
  // Roll: right edge up (+) tilts the "right" axis upwards.
  const right = right0.map((v, i) => v * Math.cos(r) + up0[i]! * Math.sin(r));
  const up = up0.map((v, i) => v * Math.cos(r) - right0[i]! * Math.sin(r));
  const f = cam.width / 2 / Math.tan(toRad(cam.hfovDeg) / 2);
  return (az, alt) => {
    const a = toRad(az);
    const e = toRad(alt);
    const d = [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)];
    const dot = (v: number[]): number => v[0]! * d[0]! + v[1]! * d[1]! + v[2]! * d[2]!;
    const z = dot(fwd);
    if (z <= 1e-3) return null;
    return { x: cam.width / 2 + (f * dot(right)) / z, y: cam.height / 2 - (f * dot(up)) / z };
  };
}

/** Screen polyline of the skyline for the current view (segments of consecutive in-front points). */
export function skylineScreenPath(
  h: HorizonProfile,
  pose: OverlayPose,
  cam: OverlayCamera,
  stepDeg = 0.5,
): { x: number; y: number }[][] {
  const proj = makeScreenProjector(pose, cam);
  const segs: { x: number; y: number }[][] = [];
  let cur: { x: number; y: number }[] = [];
  for (let az = 0; az <= 360; az += stepDeg) {
    const s = proj(az, horizonAlt(h, az));
    const near = s && Math.abs(s.x) < cam.width * 4 && Math.abs(s.y) < cam.height * 4;
    if (s && near) cur.push(s);
    else if (cur.length) {
      segs.push(cur);
      cur = [];
    }
  }
  if (cur.length) segs.push(cur);
  return segs;
}

const CSS = `.pt-hz-overlay{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2}.pt-hz-overlay[hidden]{display:none}`;

export function createHorizonOverlay(container: HTMLElement): HorizonOverlay {
  if (typeof document !== 'undefined' && !document.getElementById('pt-hz-overlay-style')) {
    const el = document.createElement('style');
    el.id = 'pt-hz-overlay-style';
    el.textContent = CSS;
    document.head.appendChild(el);
  }
  const canvas = document.createElement('canvas');
  canvas.className = 'pt-hz-overlay';
  container.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  let drawnKey = '';
  let drawnHorizon: HorizonProfile | null = null;

  return {
    update(pose, camera, horizon) {
      if (!ctx) return;
      const dpr = window.devicePixelRatio || 1;
      // Skip the 720-point reprojection + double stroke when the view is unchanged (0.02 deg quantisation).
      const q = (v: number): number => Math.round(v * 50);
      const key = `${q(pose.heading)}|${q(pose.pitch)}|${q(pose.roll)}|${camera.width}|${camera.height}|${camera.hfovDeg}|${dpr}`;
      if (key === drawnKey && horizon === drawnHorizon) return;
      drawnKey = key;
      drawnHorizon = horizon;
      const pw = Math.round(camera.width * dpr);
      const ph = Math.round(camera.height * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, camera.width, camera.height);
      const segs = skylineScreenPath(horizon, pose, camera);
      ctx.lineJoin = 'round';
      for (const [color, width] of [['rgba(0,0,0,0.55)', 4], ['#4de1ff', 2]] as const) {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        for (const s of segs) {
          if (s.length < 2) continue;
          ctx.beginPath();
          ctx.moveTo(s[0]!.x, s[0]!.y);
          for (let i = 1; i < s.length; i++) ctx.lineTo(s[i]!.x, s[i]!.y);
          ctx.stroke();
        }
      }
    },
    setVisible(v) {
      canvas.hidden = !v;
    },
    destroy() {
      canvas.remove();
    },
  };
}
