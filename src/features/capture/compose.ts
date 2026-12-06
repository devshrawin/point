import type { CaptureInfo, CaptureLabel, CaptureLayers } from './types';

export interface SourceRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Source rectangle of a video (vw x vh) that is visible in a pane (pw x ph)
 * when displayed with `object-fit: cover` (centered).
 */
export function coverSourceRect(vw: number, vh: number, pw: number, ph: number): SourceRect {
  if (vw <= 0 || vh <= 0 || pw <= 0 || ph <= 0) return { sx: 0, sy: 0, sw: Math.max(vw, 0), sh: Math.max(vh, 0) };
  const scale = Math.max(pw / vw, ph / vh);
  const sw = pw / scale;
  const sh = ph / scale;
  return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh };
}

export function formatDistance(m: number): string {
  if (!Number.isFinite(m)) return '–';
  return m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 1 : 2)} km` : `${Math.round(m)} m`;
}

const fmtCoord = (lat: number, lon: number): string =>
  `${Math.abs(lat).toFixed(5)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(5)}°${lon >= 0 ? 'E' : 'W'}`;

/** Text lines of the bottom info bar (pure, testable). */
export function infoLines(info: CaptureInfo): string[] {
  const lines: string[] = [];
  const t = info.target;
  if (t) {
    const range = t.nearM != null && t.farM != null ? ` (${formatDistance(t.nearM)}–${formatDistance(t.farM)})` : '';
    const elev = t.elevationM != null ? ` · ${Math.round(t.elevationM)} m elev` : '';
    lines.push(`Target ${formatDistance(t.distanceM)}${range} · ${t.method}${elev}`);
    lines.push(`Target ${fmtCoord(t.lat, t.lon)}`);
  } else {
    lines.push('No target');
  }
  lines.push(`You ${fmtCoord(info.me.lat, info.me.lon)}`);
  lines.push(`Heading ${info.heading.toFixed(0)}° · Pitch ${info.pitch.toFixed(1)}°`);
  lines.push(new Date(info.time).toLocaleString());
  return lines;
}

export interface CaptureArgs {
  video: HTMLVideoElement;
  layers: CaptureLayers;
  info: CaptureInfo;
  /** Pane size in CSS pixels; defaults to the video element's client size. */
  width?: number;
  height?: number;
}

const KIND_COLOR: Record<CaptureLabel['kind'], string> = {
  poi: '#ffd24a',
  aircraft: '#6fd0ff',
  sun: '#ffb020',
  moon: '#d8e0ff',
  other: '#ffffff',
};

function drawLabels(ctx: CanvasRenderingContext2D, labels: CaptureLabel[]): void {
  ctx.textBaseline = 'top';
  for (const l of labels) {
    ctx.font = '600 12px system-ui, sans-serif';
    const w1 = ctx.measureText(l.text).width;
    let w2 = 0;
    if (l.sub) {
      ctx.font = '11px system-ui, sans-serif';
      w2 = ctx.measureText(l.sub).width;
    }
    const w = Math.max(w1, w2) + 12;
    const h = l.sub ? 34 : 20;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(l.x, l.y, w, h);
    ctx.fillStyle = KIND_COLOR[l.kind];
    ctx.fillRect(l.x, l.y, 3, h);
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.fillStyle = '#fff';
    ctx.fillText(l.text, l.x + 8, l.y + 4);
    if (l.sub) {
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.fillText(l.sub, l.x + 8, l.y + 19);
    }
  }
}

function drawCrosshair(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.lineWidth = 1.5;
  const r = 14;
  const gap = 4;
  ctx.beginPath();
  ctx.moveTo(cx - r, cy);
  ctx.lineTo(cx - gap, cy);
  ctx.moveTo(cx + gap, cy);
  ctx.lineTo(cx + r, cy);
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx, cy - gap);
  ctx.moveTo(cx, cy + gap);
  ctx.lineTo(cx, cy + r);
  ctx.stroke();
}

function drawInfoBar(ctx: CanvasRenderingContext2D, w: number, h: number, info: CaptureInfo): void {
  const lines = infoLines(info);
  const lh = 15;
  const pad = 10;
  const barH = lines.length * lh + pad * 2;
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.fillRect(0, h - barH, w, barH);
  ctx.textBaseline = 'top';
  ctx.font = '12px ui-monospace, Menlo, monospace';
  ctx.fillStyle = '#fff';
  lines.forEach((ln, i) => ctx.fillText(ln, pad, h - barH + pad + i * lh, w - pad * 2));
  ctx.font = '700 13px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255,255,255,0.85)';
  ctx.fillText('Point', w - pad, h - pad - 13);
  ctx.textAlign = 'left';
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, q: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const fallback = (): void => {
      try {
        const url = canvas.toDataURL(type, q);
        const bin = atob(url.slice(url.indexOf(',') + 1));
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        resolve(new Blob([u8], { type }));
      } catch (e) {
        reject(e);
      }
    };
    if (typeof canvas.toBlob !== 'function') return fallback();
    canvas.toBlob((b) => (b ? resolve(b) : fallback()), type, q);
  });
}

/** Composite video frame + overlays + info bar into a JPEG Blob (without EXIF). */
export async function captureFrame({ video, layers, info, width, height }: CaptureArgs): Promise<Blob> {
  const pw = Math.round(width ?? video.clientWidth ?? 0) || video.videoWidth;
  const ph = Math.round(height ?? video.clientHeight ?? 0) || video.videoHeight;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(pw * scale);
  canvas.height = Math.round(ph * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);

  if (video.videoWidth > 0) {
    const { sx, sy, sw, sh } = coverSourceRect(video.videoWidth, video.videoHeight, pw, ph);
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
  }
  if (layers.skyCanvas && layers.skyCanvas.width > 0) ctx.drawImage(layers.skyCanvas, 0, 0, pw, ph);
  if (layers.labels?.length) drawLabels(ctx, layers.labels);
  drawCrosshair(ctx, pw / 2, ph / 2);
  drawInfoBar(ctx, pw, ph, info);
  return canvasToBlob(canvas, 'image/jpeg', 0.9);
}
