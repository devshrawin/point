/** Small mobile UI pieces: height measurement panel and sun-calibration button. */
import type { CameraPose } from '../../sensors/pose';
import type { LatLon } from '../../geo/math';
import { calibrateOnSunAt, SUN_SAFETY_WARNING } from './calibrate';
import { createHeightSession, type HeightState } from './height';
import { ensureStyle } from './styles';

export type UiPose = CameraPose & LatLon;

const CSS = `
.pt-sky-panel{box-sizing:border-box;padding:10px 12px;border-radius:14px;background:rgba(18,20,28,.82);color:#fff;
  font:14px/1.35 system-ui,sans-serif;backdrop-filter:blur(8px);max-width:320px}
.pt-sky-title{font-weight:700;margin-bottom:4px}
.pt-sky-msg{margin:4px 0 8px;opacity:.9}
.pt-sky-warn{margin:4px 0 8px;padding:6px 8px;border-radius:8px;background:rgba(255,170,0,.18);border:1px solid rgba(255,170,0,.5);font-size:12.5px}
.pt-sky-row{display:flex;gap:8px}
.pt-sky-btn{flex:1;min-height:44px;border:0;border-radius:10px;background:#ffd23c;color:#1a1a1a;font:600 15px system-ui,sans-serif;cursor:pointer}
.pt-sky-btn.pt-sky-secondary{background:rgba(255,255,255,.18);color:#fff}
.pt-sky-result{font-size:22px;font-weight:700}
.pt-sky-error{color:#ff9a8a}
`;

export interface HeightPanelDeps {
  getPose(): { pitch: number };
  /** Horizontal distance to the target in metres, or null if no target selected. */
  getDistance(): number | null;
}

export interface UiHandle {
  element: HTMLElement;
  destroy(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function createHeightPanel(container: HTMLElement, deps: HeightPanelDeps): UiHandle {
  ensureStyle('pt-sky-style-ui', CSS);
  const root = el('div', 'pt-sky-panel pt-sky-height');
  const title = el('div', 'pt-sky-title', 'Measure height');
  const msg = el('div', 'pt-sky-msg');
  msg.setAttribute('role', 'status');
  const row = el('div', 'pt-sky-row');
  const main = el('button', 'pt-sky-btn');
  const aux = el('button', 'pt-sky-btn pt-sky-secondary', 'Reset');
  main.type = aux.type = 'button';
  row.append(main, aux);
  root.append(title, msg, row);
  container.appendChild(root);

  let hint = '';
  const session = createHeightSession({ onChange: render });

  function render(s: HeightState = session.getState()): void {
    msg.className = 'pt-sky-msg';
    aux.hidden = s.step === 'idle';
    switch (s.step) {
      case 'idle':
        msg.textContent = hint || 'Select a target first so the distance is known, then start.';
        main.textContent = 'Start';
        break;
      case 'aim-base':
        msg.textContent = `Distance ${Math.round(s.distance ?? 0)} m. Aim the crosshair at the BASE of the object and tap.`;
        main.textContent = 'Mark base';
        break;
      case 'aim-top':
        msg.textContent = 'Now aim at the TOP and tap.';
        main.textContent = 'Mark top';
        break;
      case 'result':
        if (s.result?.ok) {
          msg.className = 'pt-sky-msg pt-sky-result';
          msg.textContent = `≈ ${s.result.height.toFixed(s.result.height < 10 ? 1 : 0)} m`;
        } else {
          msg.className = 'pt-sky-msg pt-sky-error';
          msg.textContent = s.result?.message ?? 'Measurement failed.';
        }
        main.textContent = 'Measure again';
        break;
    }
  }

  main.addEventListener('click', () => {
    const s = session.getState();
    if (s.step === 'idle' || s.step === 'result') {
      const d = deps.getDistance();
      if (d === null || !(d > 0)) {
        hint = 'No target distance available yet.';
        session.reset();
        render();
        return;
      }
      hint = '';
      session.start(d);
    } else {
      session.capture(deps.getPose().pitch);
    }
  });
  aux.addEventListener('click', () => {
    hint = '';
    session.reset();
    render();
  });
  render();
  return { element: root, destroy: () => root.remove() };
}

export interface SunCalibrateDeps {
  getPose(): UiPose;
  /** Receives the additive heading offset (deg). */
  onOffset(headingOffset: number): void;
  /** Optional additive pitch offset. */
  onPitchOffset?(pitchOffset: number): void;
  /** Clock override (tests). */
  now?(): Date;
}

export function createSunCalibrateButton(container: HTMLElement, deps: SunCalibrateDeps): UiHandle {
  ensureStyle('pt-sky-style-ui', CSS);
  const root = el('div', 'pt-sky-panel pt-sky-calibrate');
  const open = el('button', 'pt-sky-btn', 'Calibrate compass with sun');
  open.type = 'button';
  const body = el('div', '');
  body.hidden = true;
  const warn = el('div', 'pt-sky-warn', SUN_SAFETY_WARNING);
  const msg = el('div', 'pt-sky-msg');
  msg.setAttribute('role', 'status');
  const row = el('div', 'pt-sky-row');
  const go = el('button', 'pt-sky-btn', 'Capture');
  const cancel = el('button', 'pt-sky-btn pt-sky-secondary', 'Cancel');
  go.type = cancel.type = 'button';
  row.append(go, cancel);
  body.append(warn, msg, row);
  root.append(open, body);
  container.appendChild(root);

  const setOpen = (v: boolean): void => {
    body.hidden = !v;
    open.hidden = v;
  };
  open.addEventListener('click', () => {
    msg.textContent = '';
    msg.className = 'pt-sky-msg';
    setOpen(true);
  });
  cancel.addEventListener('click', () => setOpen(false));
  go.addEventListener('click', () => {
    const pose = deps.getPose();
    const r = calibrateOnSunAt((deps.now ?? (() => new Date()))(), pose, pose);
    if (r.ok) {
      deps.onOffset(r.headingOffset);
      deps.onPitchOffset?.(r.pitchOffset);
      msg.className = 'pt-sky-msg';
      msg.textContent = `Compass corrected by ${r.headingOffset.toFixed(1)}°.`;
      setOpen(false);
      open.textContent = `Compass calibrated (${r.headingOffset >= 0 ? '+' : ''}${r.headingOffset.toFixed(1)}°) – redo`;
    } else {
      msg.className = 'pt-sky-msg pt-sky-error';
      msg.textContent = r.message;
    }
  });
  return { element: root, destroy: () => root.remove() };
}
