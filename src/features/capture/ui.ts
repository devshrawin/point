import { trapDialog, type DialogHandle } from '../../ui/a11y';
import { fmtNum, formatDistance } from './compose';
import type { Gallery } from './gallery';
import type { CaptureMeta, CaptureShot, ShotSummary } from './types';

const CSS = `
.pt-cap-shutter{position:absolute;width:64px;height:64px;min-width:44px;min-height:44px;border-radius:50%;border:4px solid #fff;background:rgba(255,255,255,.25);padding:0;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;z-index:30}
.pt-cap-shutter::after{content:"";position:absolute;inset:6px;border-radius:50%;background:#fff;transition:transform .1s}
.pt-cap-shutter:active::after{transform:scale(.88)}
.pt-cap-shutter[disabled]{opacity:.5}
.pt-cap-flash{position:fixed;inset:0;background:#fff;opacity:0;pointer-events:none;z-index:100}
.pt-cap-flash.pt-cap-on{animation:pt-cap-flash .3s ease-out}
@media(prefers-reduced-motion:reduce){.pt-cap-flash.pt-cap-on{animation:none}.pt-cap-shutter::after{transition:none}}
@keyframes pt-cap-flash{0%{opacity:.85}100%{opacity:0}}
.pt-cap-sheet{position:fixed;inset:0;z-index:90;background:rgba(10,12,16,.96);color:#fff;display:none;flex-direction:column;font:14px system-ui,sans-serif;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom);padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)}
.pt-cap-sheet.pt-cap-open{display:flex}
.pt-cap-head{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;font-weight:600}
.pt-cap-btn{min-width:44px;min-height:44px;padding:0 14px;border:0;border-radius:10px;background:rgba(255,255,255,.14);color:#fff;font:inherit;cursor:pointer;touch-action:manipulation}
.pt-cap-btn.pt-cap-danger{background:rgba(220,60,60,.6)}
.pt-cap-grid{flex:1;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:4px;padding:4px;align-content:start}
.pt-cap-thumb{padding:0;border:0;background:#222;aspect-ratio:1;overflow:hidden;cursor:pointer;min-height:44px}
.pt-cap-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.pt-cap-empty{padding:32px;text-align:center;opacity:.7}
.pt-cap-full{flex:1;display:flex;flex-direction:column;min-height:0}
.pt-cap-full img{flex:1;min-height:0;width:100%;object-fit:contain}
.pt-cap-meta{padding:8px 12px;font-size:12px;opacity:.85;line-height:1.5}
.pt-cap-actions{display:flex;gap:8px;flex-wrap:wrap;padding:8px 12px}
`;

let cssInjected = false;
function injectCss(): void {
  if (cssInjected) return;
  cssInjected = true;
  const s = document.createElement('style');
  s.textContent = CSS;
  document.head.appendChild(s);
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
  attrs?: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

export interface CaptureButtonDeps {
  /** Called on tap. Throwing/rejecting re-enables the button and is reported via onError. */
  onCapture: () => void | Promise<void>;
  /** Receives errors thrown/rejected by onCapture. Defaults to console.error. */
  onError?: (err: unknown) => void;
  /** Optional CSS positioning, e.g. { right: '16px', bottom: '120px' }. */
  style?: Partial<CSSStyleDeclaration>;
}

export interface CaptureButton {
  el: HTMLButtonElement;
  flash(): void;
  setDisabled(v: boolean): void;
  destroy(): void;
}

export function createCaptureButton(container: HTMLElement, deps: CaptureButtonDeps): CaptureButton {
  injectCss();
  const btn = h('button', 'pt-cap-shutter', undefined, { type: 'button', 'aria-label': 'Capture snapshot' });
  if (deps.style) Object.assign(btn.style, deps.style);
  const flashEl = h('div', 'pt-cap-flash');
  const flash = (): void => {
    flashEl.classList.remove('pt-cap-on');
    void flashEl.offsetWidth;
    flashEl.classList.add('pt-cap-on');
  };
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    btn.disabled = true;
    flash();
    Promise.resolve()
      .then(() => deps.onCapture())
      .catch((err: unknown) => {
        try {
          (deps.onError ?? ((e: unknown) => console.error('Capture failed', e)))(err);
        } catch (e) {
          console.error('Capture onError handler threw', e);
        }
      })
      .finally(() => {
        btn.disabled = false;
      });
  });
  container.append(btn, flashEl);
  return {
    el: btn,
    flash,
    setDisabled: (v) => {
      btn.disabled = v;
    },
    destroy: () => {
      btn.remove();
      flashEl.remove();
    },
  };
}

export interface GallerySheetDeps {
  gallery: Gallery;
  /** "Show on map" callback; button hidden if omitted or shot has no target. */
  onShowOnMap?: (meta: CaptureMeta, shot: CaptureShot) => void;
  onToast?: (msg: string) => void;
}

export interface GallerySheet {
  open(): Promise<void>;
  close(): void;
  refresh(): Promise<void>;
  destroy(): void;
}

export function fileName(shot: CaptureShot): string {
  const d = new Date(shot.createdAt);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `point-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
}

function download(shot: CaptureShot): void {
  const url = URL.createObjectURL(shot.blob);
  const a = h('a', undefined, undefined, { href: url, download: fileName(shot) });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function share(shot: CaptureShot): Promise<void> {
  const file = new File([shot.blob], fileName(shot), { type: 'image/jpeg' });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (typeof nav.share === 'function' && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: 'Point' });
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') download(shot);
    }
  } else download(shot);
}

export function createGallerySheet(container: HTMLElement, deps: GallerySheetDeps): GallerySheet {
  injectCss();
  const root = h('div', 'pt-cap-sheet', undefined, { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Captures', 'aria-labelledby': 'pt-cap-title' });
  let dialog: DialogHandle | null = null;
  /** Content is replaced on every view change, which drops focus to <body>: put it back inside the dialog. */
  const refocus = (): void => {
    if (!root.contains(document.activeElement)) dialog?.refocus();
  };
  container.appendChild(root);
  let urls: string[] = [];
  const revoke = (): void => {
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
  };
  const objUrl = (b: Blob): string => {
    const u = URL.createObjectURL(b);
    urls.push(u);
    return u;
  };

  // Async guard: every await in showGrid/showFull re-checks that it is still the latest
  // render and that the sheet is open, so slow IndexedDB reads cannot repaint a closed
  // sheet or overwrite a newer view (and object URLs are never created for stale renders).
  let gen = 0;
  let isOpen = false;
  const toast = (msg: string): void => deps.onToast?.(msg);
  const fail = (what: string, e: unknown): void => {
    console.error(what, e);
    toast(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  };

  const close = (): void => {
    gen++;
    isOpen = false;
    root.classList.remove('pt-cap-open');
    root.replaceChildren();
    revoke();
    dialog?.release();
    dialog = null;
  };

  const metaLines = (m: CaptureMeta): string[] => {
    const l = [Number.isFinite(m.time) ? new Date(m.time).toLocaleString() : '–'];
    if (m.target) l.push(`Target ${formatDistance(m.target.distanceM)} · ${m.target.method} · ${fmtNum(m.target.lat, 5)}, ${fmtNum(m.target.lon, 5)}`);
    l.push(`You ${fmtNum(m.me.lat, 5)}, ${fmtNum(m.me.lon, 5)} · heading ${fmtNum(m.heading, 0, '°')}`);
    return l;
  };

  const header = (title: string, onBack: () => void, backLabel: string): HTMLElement => {
    const head = h('div', 'pt-cap-head');
    const back = h('button', 'pt-cap-btn', backLabel, { type: 'button' });
    back.addEventListener('click', onBack);
    head.append(back, h('span', undefined, title, { id: 'pt-cap-title', role: 'heading', 'aria-level': '2' }), h('span'));
    return head;
  };

  const renderFull = (shot: CaptureShot): void => {
    revoke();
    root.replaceChildren();
    const full = h('div', 'pt-cap-full');
    const img = h('img', undefined, undefined, { alt: `Captured photo, ${new Date(shot.createdAt).toLocaleString()}` });
    img.src = objUrl(shot.blob);
    const meta = h('div', 'pt-cap-meta');
    for (const line of metaLines(shot.meta)) meta.appendChild(h('div', undefined, line));
    const actions = h('div', 'pt-cap-actions');
    const mk = (label: string, fn: () => void, cls = ''): void => {
      const b = h('button', `pt-cap-btn ${cls}`.trim(), label, { type: 'button' });
      b.addEventListener('click', fn);
      actions.appendChild(b);
    };
    mk('Share', () => void share(shot).catch((e: unknown) => fail('Share failed', e)));
    mk('Download', () => {
      try {
        download(shot);
      } catch (e) {
        fail('Download failed', e);
      }
    });
    if (deps.onShowOnMap && shot.meta.target) mk('Show on map', () => deps.onShowOnMap?.(shot.meta, shot));
    mk('Delete', () => {
      void deps.gallery
        .remove(shot.id)
        .then(() => {
          toast('Deleted');
          return showGrid();
        })
        .catch((e: unknown) => fail('Delete failed', e));
    }, 'pt-cap-danger');
    full.append(img, meta, actions);
    root.append(header('Capture', () => void showGrid(), 'Back'), full);
    refocus();
  };

  async function showFull(summary: ShotSummary): Promise<void> {
    const my = ++gen;
    let shot: CaptureShot | undefined;
    try {
      shot = await deps.gallery.get(summary.id);
    } catch (e) {
      if (my === gen && isOpen) fail('Could not open capture', e);
      return;
    }
    if (my !== gen || !isOpen) return;
    if (!shot) {
      toast('Capture no longer exists');
      return showGrid();
    }
    renderFull(shot);
  }

  async function showGrid(): Promise<void> {
    const my = ++gen;
    let shots: ShotSummary[];
    try {
      shots = await deps.gallery.listSummaries();
    } catch (e) {
      if (my === gen && isOpen) {
        fail('Could not load captures', e);
        revoke();
        root.replaceChildren();
        root.appendChild(header('Captures', close, 'Close'));
        root.appendChild(h('div', 'pt-cap-empty', 'Captures could not be loaded.'));
        refocus();
      }
      return;
    }
    if (my !== gen || !isOpen) return;
    revoke();
    root.replaceChildren();
    root.appendChild(header(`Captures (${shots.length})`, close, 'Close'));
    if (deps.gallery.persistent === false) {
      root.appendChild(h('div', 'pt-cap-empty', 'Storage unavailable: captures are kept in memory only and will be lost on reload.'));
    }
    if (!shots.length) {
      root.appendChild(h('div', 'pt-cap-empty', 'No captures yet.'));
      refocus();
      return;
    }
    const grid = h('div', 'pt-cap-grid');
    for (const [i, s] of shots.entries()) {
      const b = h('button', 'pt-cap-thumb', undefined, { type: 'button', 'aria-label': `Open capture ${i + 1} of ${shots.length}, ${new Date(s.createdAt).toLocaleString()}` });
      const img = h('img', undefined, undefined, { alt: '', loading: 'lazy' });
      img.src = objUrl(s.thumbBlob);
      b.appendChild(img);
      b.addEventListener('click', () => void showFull(s));
      grid.appendChild(b);
    }
    root.appendChild(grid);
    refocus();
  }

  return {
    async open() {
      isOpen = true;
      root.classList.add('pt-cap-open');
      root.replaceChildren(header('Captures', close, 'Close')); // labelled + focusable immediately; the grid replaces it once loaded
      dialog ??= trapDialog(root, close);
      await showGrid();
    },
    close,
    refresh: showGrid,
    destroy() {
      close();
      root.remove();
    },
  };
}
