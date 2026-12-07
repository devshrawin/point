// Client for POST {proxy}/identify: frame capture (object-fit: cover aware) + typed request/errors.

import type { IdentifyContext } from './context';
import { normalizeHelperUrl } from '../aircraft/sources';
import { geminiBody, geminiUrl, parseGeminiResponse } from './shared';

/** 'claude' / 'gemini' go through the proxy; 'gemini-key' calls Google directly with the user's own key. */
export type IdentifyProvider = 'claude' | 'gemini' | 'gemini-key';

export interface IdentifyResult {
  name: string | null;
  kind: string | null;
  /** 0..1 */
  confidence: number;
  summary: string;
  facts: string[];
  usedContext: string[];
}

export type IdentifyErrorKind = 'no-proxy' | 'capture' | 'network' | 'rate-limited' | 'upstream' | 'aborted';

export class IdentifyError extends Error {
  readonly kind: IdentifyErrorKind;
  readonly status?: number;
  /** Seconds, for kind === 'rate-limited'. */
  readonly retryAfterSec?: number;
  constructor(kind: IdentifyErrorKind, message: string, extra: { status?: number; retryAfterSec?: number } = {}) {
    super(message);
    this.name = 'IdentifyError';
    this.kind = kind;
    this.status = extra.status;
    this.retryAfterSec = extra.retryAfterSec;
  }
}

export interface Pane {
  width: number;
  height: number;
}

export const MAX_SIDE = 1024;
export const JPEG_QUALITY = 0.8;

/** Source rectangle (in video pixels) visible under `object-fit: cover` in a pane. */
export function coverCrop(vw: number, vh: number, pane: Pane): { sx: number; sy: number; sw: number; sh: number } {
  if (!(vw > 0 && vh > 0 && pane.width > 0 && pane.height > 0)) return { sx: 0, sy: 0, sw: vw, sh: vh };
  const scale = Math.max(pane.width / vw, pane.height / vh);
  const sw = Math.min(vw, pane.width / scale);
  const sh = Math.min(vh, pane.height / scale);
  return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh };
}

/** Output size with the long side capped at MAX_SIDE (never upscales). */
export function fitMax(w: number, h: number, max = MAX_SIDE): { width: number; height: number } {
  const k = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/** Grabs the visible part of the video as base64 JPEG (no data: prefix). */
export function captureFrame(video: HTMLVideoElement, pane?: Pane): string {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) throw new IdentifyError('capture', 'camera not ready');
  const { sx, sy, sw, sh } = coverCrop(vw, vh, pane ?? { width: vw, height: vh });
  const { width, height } = fitMax(sw, sh);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) throw new IdentifyError('capture', 'canvas unavailable');
  g.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
  const url = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  const comma = url.indexOf(',');
  if (!url.startsWith('data:image/jpeg') || comma < 0) throw new IdentifyError('capture', 'JPEG encoding failed');
  return url.slice(comma + 1);
}

export function identifyUrl(proxyUrl: string): string {
  const base = normalizeHelperUrl(proxyUrl);
  return base.endsWith('/identify') ? base : `${base}/identify`;
}

export interface IdentifyOptions {
  proxyUrl: string | null | undefined;
  /** Default 'claude' (proxy). */
  provider?: IdentifyProvider;
  /** Required for provider 'gemini-key'. Only ever sent to generativelanguage.googleapis.com. */
  geminiKey?: string | null;
  /** Optional Gemini model id override. */
  geminiModel?: string | null;
  context: IdentifyContext;
  /** Camera element; used unless `image` is given. */
  video?: HTMLVideoElement;
  /** Visible pane size for the object-fit: cover crop. Defaults to the full frame. */
  pane?: Pane;
  /** Pre-encoded base64 JPEG (skips capture). */
  image?: string;
  signal?: AbortSignal;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

function parseResult(o: unknown): IdentifyResult | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  if (typeof r.summary !== 'string') return null;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const conf = Number(r.confidence);
  return {
    name: typeof r.name === 'string' && r.name ? r.name : null,
    kind: typeof r.kind === 'string' && r.kind ? r.kind : null,
    confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0,
    summary: r.summary,
    facts: strs(r.facts),
    usedContext: strs(r.usedContext),
  };
}

export const IDENTIFY_TIMEOUT_MS = 45_000;

/** Combines the caller's signal with a timeout; `timedOut()` tells which one fired. */
function withTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; timedOut: () => boolean; done: () => void } {
  const ac = new AbortController();
  let timed = false;
  const timer = setTimeout(() => {
    timed = true;
    ac.abort();
  }, ms);
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ac.signal,
    timedOut: () => timed,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export async function identifyTarget(opts: IdentifyOptions): Promise<IdentifyResult> {
  const direct = opts.provider === 'gemini-key';
  if (direct ? !opts.geminiKey?.trim() : !opts.proxyUrl?.trim()) {
    throw new IdentifyError('no-proxy', 'Add a Gemini key or proxy in Settings to use Identify');
  }
  let image = opts.image;
  if (!image) {
    if (!opts.video) throw new IdentifyError('capture', 'no video element');
    image = captureFrame(opts.video, opts.pane);
  }
  const doFetch = opts.fetch ?? fetch;
  const t = withTimeout(opts.signal, IDENTIFY_TIMEOUT_MS);
  try {
    return await request(opts, doFetch, image, t.signal, t.timedOut);
  } finally {
    t.done();
  }
}

async function request(
  opts: IdentifyOptions,
  doFetch: typeof fetch,
  image: string,
  signal: AbortSignal,
  timedOut: () => boolean,
): Promise<IdentifyResult> {
  const direct = opts.provider === 'gemini-key';
  let res: Response;
  try {
    res = direct
      ? await doFetch(geminiUrl(opts.geminiModel), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': opts.geminiKey!.trim() },
          body: JSON.stringify(geminiBody(image, opts.context, opts.geminiModel)),
          signal,
          referrerPolicy: 'no-referrer',
        })
      : await doFetch(identifyUrl(opts.proxyUrl!), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ image, context: opts.context, ...(opts.provider === 'gemini' ? { provider: 'gemini' } : {}) }),
          signal,
        });
  } catch (e) {
    if (timedOut()) throw new IdentifyError('network', 'Timed out');
    if (opts.signal?.aborted || (e as { name?: string })?.name === 'AbortError') {
      throw new IdentifyError('aborted', 'Request cancelled');
    }
    throw new IdentifyError('network', direct ? 'Could not reach Google' : 'Could not reach the identify proxy');
  }

  if (res.status === 429) {
    const ra = Number(res.headers.get('Retry-After'));
    throw new IdentifyError('rate-limited', 'Too many requests, try again shortly', {
      status: 429,
      retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : 10,
    });
  }
  if (!res.ok) {
    let msg = `Identify failed (${res.status})`;
    if (direct) {
      // Fixed messages: never echo Google's text (it can quote request details).
      if (res.status === 400 || res.status === 401 || res.status === 403) msg = 'Google rejected the Gemini key or request. Check the key in Settings.';
      else if (res.status === 404) msg = 'Gemini model not found. Check the model id in Settings.';
    } else {
      try {
        const j = (await res.json()) as { error?: unknown };
        if (typeof j?.error === 'string') msg = j.error;
      } catch {
        /* keep default */
      }
    }
    throw new IdentifyError('upstream', msg, { status: res.status });
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    // The body read is also cut short by the timeout / a cancel: report those as what they are.
    if (timedOut()) throw new IdentifyError('network', 'Timed out');
    if (signal.aborted) throw new IdentifyError('aborted', 'Request cancelled');
    throw new IdentifyError('upstream', direct ? 'Invalid response from Google' : 'Invalid response from proxy', { status: res.status });
  }
  const result = direct ? parseGeminiResponse(json) : parseResult(json);
  if (!result) throw new IdentifyError('upstream', direct ? 'Unexpected response from Google' : 'Unexpected response from proxy', { status: res.status });
  return result;
}
