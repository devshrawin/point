import './calibrate.css';
import { el } from './dom';
import { trapDialog, type DialogHandle } from './a11y';
import type { OrientationSensor } from '../sensors/orientation';

const KEY = 'point.calibrated.v1';
/** iOS webkitCompassAccuracy thresholds, degrees (smaller = better). */
/** At or below this the compass is good (Apple documents ~15 deg as a usable heading). */
export const GOOD_DEG = 15;
/** At or below this it is acceptable if it stays there for OK_HOLD_MS (iOS sometimes never reports better than ~20). */
export const OK_DEG = 25;
/** Worse than this for REPROMPT_BAD_MS triggers the re-calibration pill. */
export const BAD_DEG = 30;
/** Minimum time the card is shown so the user sees what to do, even with an already-good compass. */
const MIN_DWELL_MS = 2500;
/** Accuracy must stay <= OK_DEG this long to finish when it never reaches GOOD_DEG. */
const OK_HOLD_MS = 3000;
/** Accuracy must stay <= GOOD_DEG this long (rejects a single lucky reading). */
const GOOD_HOLD_MS = 1000;
/** Accuracy must stay > BAD_DEG this long before the pill appears. */
const REPROMPT_BAD_MS = 5000;
/** Minimum gap between pills. */
const REPROMPT_GAP_MS = 120_000;
/** Accuracy reported when uncalibrated (webkitCompassAccuracy < 0): maps to 0% progress. */
const UNCALIBRATED_DEG = 45;
/** No orientation data at all after this long: say so instead of leaving a dead progress bar. */
const NO_DATA_MS = 6000;

/** Number of calibration cards currently open (the re-prompt pill stays quiet while one is). */
let cardsOpen = 0;

/**
 * Motion coverage for devices without a compass accuracy value (Android): a figure-8 wave sweeps the
 * heading through part of the circle and swings pitch and roll. Done when the yaw has touched
 * >= YAW_BINS_REQUIRED bins of YAW_BIN_DEG (6 x 22.5 = a contiguous sweep of more than 90 degrees; a
 * relaxed figure-8 does ~+-60 = 120 degrees, which always touches 6 or more bins regardless of where the
 * wave starts, whereas coarser 45-degree octants could miss by landing on a bin edge) and
 * >= SWING_DEG of beta and gamma range each (a real figure-8 rolls and pitches by +-30 = 60 degrees).
 */
export class CoverageTracker {
  static readonly YAW_BIN_DEG = 22.5;
  static readonly YAW_BINS_REQUIRED = 6;
  static readonly SWING_DEG = 45;
  private octants = new Set<number>();
  private bMin = Infinity;
  private bMax = -Infinity;
  private gMin = Infinity;
  private gMax = -Infinity;
  /** Number of samples that carried any usable angle. */
  samples = 0;

  add(alpha: number | null, beta: number | null, gamma: number | null): void {
    if ([alpha, beta, gamma].some((v) => v !== null && Number.isFinite(v))) this.samples++;
    if (alpha !== null && Number.isFinite(alpha)) this.octants.add(Math.floor((((alpha % 360) + 360) % 360) / CoverageTracker.YAW_BIN_DEG));
    if (beta !== null && Number.isFinite(beta)) {
      this.bMin = Math.min(this.bMin, beta);
      this.bMax = Math.max(this.bMax, beta);
    }
    if (gamma !== null && Number.isFinite(gamma)) {
      this.gMin = Math.min(this.gMin, gamma);
      this.gMax = Math.max(this.gMax, gamma);
    }
  }

  private parts(): [number, number, number] {
    const range = (lo: number, hi: number): number => (hi >= lo ? Math.min(1, (hi - lo) / CoverageTracker.SWING_DEG) : 0);
    return [Math.min(1, this.octants.size / CoverageTracker.YAW_BINS_REQUIRED), range(this.bMin, this.bMax), range(this.gMin, this.gMax)];
  }

  get done(): boolean {
    return this.parts().every((p) => p >= 1);
  }

  /** 0..1; held below 1 until every requirement is met. */
  get progress(): number {
    const p = this.parts();
    const v = (p[0] + p[1] + p[2]) / 3;
    return this.done ? 1 : Math.min(v, 0.97);
  }
}

/** iOS accuracy to a 0..1 fill (UNCALIBRATED_DEG = uncalibrated -> 0, <= 15 deg -> 1). */
export function accuracyProgress(deg: number): number {
  return Math.max(0, Math.min(1, (UNCALIBRATED_DEG - deg) / (UNCALIBRATED_DEG - GOOD_DEG)));
}

export function wasCalibratedBefore(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}
function markCalibrated(): void {
  try {
    localStorage.setItem(KEY, '1');
  } catch {
    /* ignore */
  }
}

export interface CalibrationOptions {
  /** Short copy and no second step (used when reopened from the re-prompt pill). */
  quick?: boolean;
  /** Skip the "point at something far away" second step. */
  skipPointStep?: boolean;
}

const NS = 'http://www.w3.org/2000/svg';
const EIGHT = 'M100 50 C130 8 182 8 182 50 C182 92 130 92 100 50 C70 8 18 8 18 50 C18 92 70 92 100 50 Z';

function figure8(): HTMLElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 200 100');
  svg.setAttribute('class', 'cal-eight');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    `<path class="cal-ghost" d="${EIGHT}"/>` +
    `<path class="cal-trail" d="${EIGHT}" pathLength="100"/>` +
    '<g class="cal-arrows"><path d="M168 24l8 8 2-11z"/><path d="M32 76l-8-8-2 11z"/></g>';
  const phone = el('div', { class: 'cal-phone' }, el('i', {}));
  return el('div', { class: 'cal-anim' }, svg, phone);
}

function uprightAnim(): HTMLElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 200 100');
  svg.setAttribute('class', 'cal-far');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    '<path d="M0 80 L40 52 L62 68 L98 36 L140 70 L170 54 L200 76 V100 H0Z" class="cal-hills"/>' +
    '<circle cx="98" cy="36" r="5" class="cal-target"/><circle cx="98" cy="36" r="5" class="cal-ping"/>';
  return el('div', { class: 'cal-anim cal-anim-far' }, svg, el('div', { class: 'cal-phone cal-phone-up' }, el('i', {})));
}

/**
 * Full-screen calibration card: step 1 waits for the compass to be good (iOS accuracy) or for enough
 * figure-8 motion (elsewhere); step 2 explains how to point. Resolves when the card is dismissed.
 */
export function showCalibration(orientation: OrientationSensor, opts: CalibrationOptions = {}): Promise<void> {
  return new Promise((resolve) => {
    const repeat = wasCalibratedBefore();
    const short = repeat || !!opts.quick;
    const cov = new CoverageTracker();
    const t0 = performance.now();
    let step: 1 | 2 | 'ok' = 1;
    let goodSince = 0;
    let okSince = 0;
    let lastLive = -1;
    let dialog: DialogHandle | null = null;
    let closed = false;
    let finishTimer: ReturnType<typeof setTimeout> | null = null;
    let noDataShown = false;
    cardsOpen++;

    const title = el('h2', { id: 'cal-title', class: 'cal-title' }, short ? 'Quick compass check' : 'Calibrate your compass');
    const desc = el('p', { id: 'cal-desc', class: 'cal-desc' }, short ? 'Wave your phone in a figure-8.' : 'Wave your phone in a figure-8 a few times.');
    const bar = el('div', { class: 'cal-bar', role: 'progressbar', 'aria-labelledby': 'cal-title', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0 }, el('i', {}));
    const fill = bar.firstElementChild as HTMLElement;
    const pct = el('p', { class: 'cal-pct', 'aria-hidden': 'true' }, '0%');
    const live = el('p', { class: 'cal-sr', role: 'status', 'aria-live': 'polite' });
    const tips = el('ul', { class: 'cal-tips' }, el('li', {}, 'Move away from metal & magnets'), el('li', {}, 'Hold phone upright to point'));
    if (short) tips.classList.add('hidden');
    const skip = el('button', { class: 'btn cal-skip', 'data-testid': 'cal-skip', onclick: () => close() }, 'Skip');
    const next = el('button', { class: 'btn primary cal-next hidden', 'data-testid': 'cal-next', onclick: () => close() }, 'Got it');
    const anim = el('div', { class: 'cal-stage' }, figure8());
    const card = el('div', { class: 'cal-card' }, anim, title, desc, bar, pct, live, tips, next, skip);
    const root = el('div', { class: 'cal', 'data-testid': 'calibrate', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cal-title', 'aria-describedby': 'cal-desc' }, card);

    const setProgress = (p: number): void => {
      const v = Math.round(p * 100);
      fill.style.width = `${v}%`;
      bar.setAttribute('aria-valuenow', String(v));
      pct.textContent = `${v}%`;
      const q = Math.floor(v / 25); // announce in quarters only
      if (q !== lastLive) {
        lastLive = q;
        live.textContent = `Calibrating, ${q * 25} percent`;
      }
    };

    const onOrient = (e: Event): void => {
      const d = e as DeviceOrientationEvent;
      cov.add(d.alpha, d.beta, d.gamma);
    };
    window.addEventListener('deviceorientation', onOrient);
    window.addEventListener('deviceorientationabsolute', onOrient);

    const toStep2 = (): void => {
      step = 2;
      anim.replaceChildren(uprightAnim());
      title.textContent = 'Now point it';
      desc.textContent = 'Hold your phone upright and point at something far away.';
      bar.classList.add('hidden');
      pct.classList.add('hidden');
      tips.classList.add('hidden');
      skip.classList.add('hidden');
      next.classList.remove('hidden');
      root.classList.remove('cal-ok');
      live.textContent = 'Step 2. Hold your phone upright and point at something far away.';
      dialog?.refocus();
    };

    const finish = (): void => {
      if (step !== 1) return;
      step = 'ok';
      markCalibrated();
      setProgress(1);
      root.classList.add('cal-ok');
      title.textContent = 'Compass ready ✓';
      desc.textContent = 'Nice. You can wave again any time it drifts.';
      live.textContent = 'Compass ready';
      finishTimer = setTimeout(() => (opts.quick || opts.skipPointStep ? close() : toStep2()), 1200);
    };

    const tick = (): void => {
      if (closed || step !== 1) return;
      const now = performance.now();
      const s = orientation.state;
      let p: number;
      let ready: boolean;
      if (s.source === 'ios') {
        const acc = s.accuracyDeg;
        p = accuracyProgress(acc);
        if (acc <= GOOD_DEG) goodSince ||= now;
        else goodSince = 0;
        if (acc <= OK_DEG) okSince ||= now;
        else okSince = 0;
        ready = (goodSince > 0 && now - goodSince >= GOOD_HOLD_MS) || (okSince > 0 && now - okSince >= OK_HOLD_MS);
        // Even a good compass gets a short moment so the user sees what to do.
        if (now - t0 < MIN_DWELL_MS) {
          ready = false;
          p = Math.min(p, 0.95);
        }
        if (!ready) p = Math.min(p, 0.97);
      } else {
        p = cov.progress;
        ready = cov.done;
        if (!noDataShown && s.source === 'none' && cov.samples === 0 && now - t0 > NO_DATA_MS) {
          noDataShown = true;
          desc.textContent = 'No motion data yet. Check that motion access is allowed, or tap Skip.';
          live.textContent = desc.textContent;
        }
      }
      setProgress(ready ? 1 : Math.max(p, 0));
      if (ready) finish();
    };
    const timer = setInterval(tick, 150);

    function close(): void {
      if (closed) return;
      closed = true;
      cardsOpen--;
      clearInterval(timer);
      if (finishTimer) clearTimeout(finishTimer);
      window.removeEventListener('deviceorientation', onOrient);
      window.removeEventListener('deviceorientationabsolute', onOrient);
      dialog?.release();
      root.remove();
      resolve();
    }

    document.body.append(root);
    dialog = trapDialog(root, close, { initialFocus: skip });
    live.textContent = `${title.textContent}. ${desc.textContent}`;
    setProgress(0);
  });
}

export interface CalibrationWatch {
  stop(): void;
}

/**
 * Non-blocking re-prompt: when the iOS compass accuracy stays worse than 30 degrees for over 5 s, show a
 * pill that reopens the card. At most once per 2 minutes. Does nothing on sources without an accuracy.
 */
export function startCalibrationWatch(orientation: OrientationSensor, opts: { now?: () => number } = {}): CalibrationWatch {
  const clock = opts.now ?? ((): number => performance.now());
  let badSince = 0;
  let lastPrompt = -Infinity;
  let pill: HTMLElement | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let open = false;

  const hide = (): void => {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    pill?.remove();
    pill = null;
  };
  const show = (): void => {
    lastPrompt = clock();
    pill = el('button', {
      class: 'cal-pill',
      'data-testid': 'cal-pill',
      onclick: () => {
        hide();
        open = true;
        void showCalibration(orientation, { quick: true }).then(() => {
          open = false;
          badSince = 0;
          lastPrompt = clock();
        });
      },
    }, 'Compass needs calibrating — tap');
    document.body.append(pill);
    hideTimer = setTimeout(hide, 20_000);
  };
  const timer = setInterval(() => {
    // A card (first-run or reopened) is the prompt: never stack a pill on it, and give the user a full
    // quiet period after closing one (even via Skip) before nagging again.
    if (cardsOpen > 0 && !open) {
      badSince = 0;
      lastPrompt = clock();
      return;
    }
    if (open || pill) {
      if (pill && orientation.state.accuracyDeg <= BAD_DEG && orientation.state.source === 'ios') hide();
      return;
    }
    const s = orientation.state;
    if (s.source !== 'ios' || s.accuracyDeg <= BAD_DEG) {
      badSince = 0;
      return;
    }
    const now = clock();
    badSince ||= now;
    if (now - badSince > REPROMPT_BAD_MS && now - lastPrompt >= REPROMPT_GAP_MS) show();
  }, 1000);
  return {
    stop() {
      clearInterval(timer);
      hide();
    },
  };
}
