import type { OrientationState } from '../sensors/orientation';
import type { TargetEstimate } from '../geo/raycast';
import { NEAR_SELF_M, type Poi, type PoiKind } from '../features/ar';
import { angleDiff, bearingTo, haversine, toDeg, type LatLon } from '../geo/math';
import { el, formatDistance, KM_FROM_M, signed } from './dom';
import { I_CHEVRON, I_CLOSE_LIGHT, I_FACING, I_RETICLE, K_BUILDING, K_GROUND, K_MANUAL, K_MOUNTAIN, K_PLACE, svg } from './icons';

/** A POI chosen by tapping its AR label. */
export interface PoiTarget {
  method: 'poi';
  distance: number;
  lat: number;
  lon: number;
  elevation: number;
  name: string;
  uncertainty: null;
  buildingName?: undefined;
  kind?: PoiKind;
}
export type UiTarget = TargetEstimate | PoiTarget;

/** What the label says right now (debounced; see Hud). */
export interface Answer {
  name: string;
  /** Plain kind for subtitles: "Mountain", "Building", "Ground"… */
  kind: string;
  /** White glyph for the round badge. */
  icon: string;
  distanceM: number;
  /** "12.4 km away", "about 350 m away", "about 12 km away" (rough). */
  distanceText: string;
  rough: boolean;
  /** "Pretty sure" / "Rough guess" / "Set by you". */
  confidence: string;
  lat: number;
  lon: number;
  /** Height above sea level of the spot (m), when known. */
  elevationM: number | null;
  /** A named peak with a known summit height: the map card says "2,128 m high". */
  tall: boolean;
  method: UiTarget['method'];
}

/** Plain-language distance: "2.4 km away", "about 350 m away". Never "1000 m" or "10.0 km". */
export function friendlyDistance(m: number): string {
  if (!Number.isFinite(m)) return 'distance unknown';
  m = Math.max(0, m);
  if (m < KM_FROM_M) return `about ${m < 100 ? Math.max(5, Math.round(m / 5) * 5) : Math.round(m / 10) * 10} m away`;
  const tenths = Math.round(m / 100);
  return `${tenths < 100 ? (tenths / 10).toFixed(1) : Math.round(m / 1000)} km away`;
}

/** Coarser wording when we are not sure: "about 3 km away", "about 12 km away". */
export function roughDistance(m: number): string {
  if (!Number.isFinite(m)) return 'distance unknown';
  m = Math.max(0, m);
  if (m < 975) return `about ${Math.max(10, Math.round(m / 50) * 50)} m away`;
  if (m < 9750) return `about ${Math.round(m / 500) / 2} km away`;
  return `about ${Math.round(m / 1000)} km away`;
}

/** Short distance for the map: "350 m", "3.0 km", "12.4 km", "134 km". */
export function shortDistance(m: number): string {
  if (!Number.isFinite(m)) return '?';
  m = Math.max(0, m);
  if (m < KM_FROM_M) return `${Math.round(m / 10) * 10} m`;
  const tenths = Math.round(m / 100);
  return tenths < 1000 ? `${(tenths / 10).toFixed(1)} km` : `${Math.round(m / 1000)} km`;
}

const DIRS16 = [
  'north', 'north-northeast', 'northeast', 'east-northeast', 'east', 'east-southeast', 'southeast', 'south-southeast',
  'south', 'south-southwest', 'southwest', 'west-southwest', 'west', 'west-northwest', 'northwest', 'north-northwest',
];
/** 16-point compass direction in words ("southwest", "north-northeast"). */
export function directionWord(deg: number): string {
  return DIRS16[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

/** How sure we are, in words. Wide near/far range or a poor compass means "Rough guess". */
export function confidenceWords(t: UiTarget, accuracyDeg: number): string {
  if (t.method === 'poi') return 'Pretty sure';
  if (t.method === 'manual') return 'Set by you';
  if (t.method === 'none') return '';
  const u = t.uncertainty;
  if (accuracyDeg > 25) return 'Rough guess';
  if (!u) return 'Pretty sure';
  if (u.farOpen) return 'Rough guess';
  return (u.farDist - u.nearDist) / Math.max(1, t.distance) <= 0.25 ? 'Pretty sure' : 'Rough guess';
}

/** Lateral slack (m) around a place when judging whether the aim passes over it. */
const POI_AIM_SLACK_M = 80;
const POI_AIM_MIN_DEG = 1.5;

/**
 * The known place the user is aiming at, judged from where they stand (not from where the ray landed):
 *  - at least NEAR_SELF_M away (the user's own building / campus is never the answer);
 *  - on the aim: |bearing(obs→place) − bearing(obs→target)| ≤ max(1.5°, atan(80 m / placeDist));
 *  - consistent in range: not hidden behind a much nearer hit (≤ 1.25 × hit + 150 m) and not far in front of it
 *    (≥ 0.6 × hit − 150 m).
 * Among candidates, the smallest angular error wins.
 */
export function poiOnAim(pois: readonly Poi[], obs: LatLon | null, target: { lat: number; lon: number; distance: number }): Poi | null {
  if (!obs) return null;
  const tb = bearingTo(obs, target);
  const td = target.distance;
  if (!Number.isFinite(td)) return null;
  let best: Poi | null = null;
  let bestErr = Infinity;
  for (const p of pois) {
    const d = haversine(obs, p);
    if (d < NEAR_SELF_M || d > td * 1.25 + 150 || d < td * 0.6 - 150) continue;
    const err = Math.abs(angleDiff(bearingTo(obs, p), tb));
    if (err > Math.max(POI_AIM_MIN_DEG, toDeg(Math.atan(POI_AIM_SLACK_M / d))) || err >= bestErr) continue;
    best = p;
    bestErr = err;
  }
  return best;
}
export const poiOnAimName = (pois: readonly Poi[], obs: LatLon | null, target: { lat: number; lon: number; distance: number }): string | null =>
  poiOnAim(pois, obs, target)?.name ?? null;

const KIND: Record<PoiKind, [string, string, boolean]> = {
  peak: ['Mountain', K_MOUNTAIN, true],
  volcano: ['Volcano', K_MOUNTAIN, true],
  saddle: ['Mountain pass', K_MOUNTAIN, true],
  tower: ['Tower', K_BUILDING, false],
  landmark: ['Landmark', K_BUILDING, false],
  building: ['Building', K_BUILDING, false],
  place: ['Place', K_PLACE, false],
};

/** "2.1–2.9 km" style range; unit is shown only once when both ends share it. */
function rangeText(a: number, b: number): string {
  const fa = formatDistance(a);
  const fb = formatDistance(b);
  const ua = fa.split(' ')[1];
  return ua === fb.split(' ')[1] ? `${fa.split(' ')[0]}–${fb.split(' ')[0]}` : `${fa}–${fb}`;
}

/** Head/tilt speed (deg/s) above which the phone counts as moving. */
const MOVING_DEG_PER_S = 30;
const SETTLE_MS = 450;
/** A new name / status must hold this long before the label changes. */
const DEBOUNCE_MS = 450;
/** While aiming at the same thing, the distance text refreshes at most this often (keeps up with a tilt sweep). */
const SAME_NAME_MS = 250;
/** From "no answer" to a first answer: the name must hold this long (a sweep must not starve it). */
const FIRST_ANSWER_MS = 250;
/** Keep the last answer (dimmed) this long after losing it (longer while the phone is moving). */
const KEEP_MS = 900;
const KEEP_MOVING_MS = 1500;
const LOCKED_ON_MS = 2600;

/** `key` includes the numbers (a change means the text differs); `skey` is only WHAT we are looking at (name / status). */
type View = { kind: 'answer'; a: Answer; key: string; skey: string } | { kind: 'status'; status: string; key: string; skey: string };

export class Hud {
  readonly root: HTMLElement;
  /** "Facing southwest" line for the top bar (placed by the app). */
  readonly facing = el('div', { class: 'facing', 'data-testid': 'facing', 'aria-hidden': 'true' });
  private readonly facingText = el('span', {});
  private readonly facingIcon = svg(I_FACING);
  private facingIdx = -1;

  private readonly heading = el('span', { 'data-testid': 'hud-heading', text: '---' });
  private readonly pitch = el('span', { 'data-testid': 'hud-pitch', text: '---' });
  private readonly acc = el('span', { 'data-testid': 'hud-acc', text: '---' });
  private readonly dMethod = el('span', { 'data-testid': 'hud-method', text: '—' });
  private readonly dElev = el('span', { 'data-testid': 'hud-elev', text: '—' });
  private readonly dRange = el('span', { 'data-testid': 'hud-range', text: '—' });
  private readonly dSpot = el('span', { 'data-testid': 'hud-spot', text: '—' });
  private readonly dConf = el('span', { 'data-testid': 'hud-confidence' });

  private readonly nameText = el('span', { 'data-testid': 'hud-name' });
  private readonly distText = el('span', { 'data-testid': 'hud-distance' });
  private readonly kindIcon = el('span', { class: 'kicon', 'aria-hidden': 'true' });
  private readonly roughDot = el('i', { class: 'rdot', 'aria-hidden': 'true' });
  /** The floating answer: tap for details (More sheet). */
  readonly label = el('button', { type: 'button', class: 'alabel', 'data-testid': 'hud-label', 'aria-label': 'Show details', onclick: () => this.onLabel() },
    this.kindIcon,
    el('span', { class: 'atext' },
      el('span', { class: 'aname' }, this.nameText, svg(I_CHEVRON)),
      el('span', { class: 'adist' }, this.roughDot, this.distText),
    ),
  );
  /** Shown while a tapped place is the target: back to "whatever is under the crosshair". */
  readonly clearBtn = el('button', { type: 'button', class: 'aclear hidden', 'data-testid': 'poi-clear', 'aria-label': 'Stop following this place', onclick: () => this.onClear() }, el('span', {}, svg(I_CLOSE_LIGHT)));
  private readonly answerEl = el('div', { class: 'answer hidden', 'data-testid': 'hud-target' },
    el('div', { class: 'leader' }),
    el('div', { class: 'abox' }, this.label, this.clearBtn),
    el('dl', { class: 'hud-details', hidden: true, 'data-testid': 'hud-details' },
      ...([
        ['Direction', this.heading],
        ['Tilt', this.pitch],
        ['Compass accuracy', this.acc],
        ['Found by', this.dMethod],
        ['Ground height', this.dElev],
        ['Distance range', this.dRange],
        ['Spot', this.dSpot],
        ['Confidence', this.dConf],
      ] as const).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]),
    ),
  );
  private readonly statusEl = el('div', { class: 'capsule status', 'data-testid': 'hud-status', text: 'Finding your location…' });
  private readonly lockedEl = el('div', { class: 'capsule locked hidden', 'data-testid': 'locked-on', 'aria-hidden': 'true' }, el('span', { class: 'gdot' }), 'Locked on');
  /** Visually hidden polite live region for the target readout; written rarely (see announce). */
  private readonly targetLive = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'data-testid': 'hud-target-live' });

  /** Set by the app. */
  onLabel: () => void = () => undefined;
  onClear: () => void = () => undefined;
  /** Called whenever the shown answer changes (new thing, new distance or none). */
  onAnswer: (a: Answer | null) => void = () => undefined;
  /** Nearby places (for naming what you are pointing at). */
  pois: readonly Poi[] = [];
  /** Where the user stands: places are named geometrically from here (see poiOnAim). */
  observer: LatLon | null = null;
  fov = 53;
  /** The GPS fix is still coarse (cell / IP): the idle hint says so. */
  coarse = false;

  private shown: View | null = null;
  private cand: { key: string; since: number } = { key: '', since: 0 };
  private lastCommit = 0;
  private lostSince = 0;
  private lastInput: { o: OrientationState; t: UiTarget | null; haveFix: boolean } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lockedTimer: ReturnType<typeof setTimeout> | undefined;
  private lastAnnounce = { key: '', dist: NaN, at: -Infinity };
  /** Last values written to the DOM: skip no-op writes. */
  private readonly written = new Map<Node, string>();
  private motion = { heading: NaN, pitch: NaN, t: 0, movingUntil: 0 };

  constructor() {
    this.facing.append(this.facingIcon, this.facingText);
    this.root = el(
      'div',
      { class: 'hud', 'data-testid': 'hud' },
      el('div', { class: 'shade-top' }),
      el('div', { class: 'reticle', 'aria-hidden': 'true' }, svg(I_RETICLE)),
      this.answerEl,
      this.statusEl,
      this.lockedEl,
      this.targetLive,
    );
  }

  /** The answer currently on screen (null while the capsule shows a hint). */
  get answer(): Answer | null {
    return this.shown?.kind === 'answer' ? this.shown.a : null;
  }

  /** Technical readouts for the More sheet's "Technical details" (label → value). */
  tech(): Record<string, string> {
    const out: Record<string, string> = {};
    const rows: [string, HTMLElement][] = [
      ['Direction', this.heading],
      ['Tilt', this.pitch],
      ['Compass accuracy', this.acc],
      ['Found by', this.dMethod],
      ['Ground height', this.dElev],
      ['Distance range', this.dRange],
      ['Spot', this.dSpot],
    ];
    for (const [k, v] of rows) out[k] = v.textContent ?? '';
    return out;
  }

  private setText(node: HTMLElement, v: string): void {
    if (this.written.get(node) === v) return;
    this.written.set(node, v);
    node.textContent = v;
  }

  update(o: OrientationState, t: UiTarget | null, haveFix: boolean): void {
    const now = performance.now();
    this.setText(this.heading, o.heading === null ? '---' : `${Math.round(o.heading)}° ${['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(o.heading / 45) % 8]}`);
    this.setText(this.pitch, o.pitch === null ? '---' : `${signed(o.pitch)}°`);
    this.setText(this.acc, `±${Math.round(o.accuracyDeg)}°${o.source === 'manual' ? ' (manual)' : ''}`);
    this.updateFacing(o.heading);
    this.trackMotion(o, now);
    this.lastInput = { o, t, haveFix };
    this.evaluate(now);
  }

  /** Top bar: "Facing southwest", with 4 degrees of hysteresis so it does not flicker on a sector edge. */
  private updateFacing(h: number | null): void {
    if (h === null) {
      if (this.facingIdx !== -1) {
        this.facingIdx = -1;
        this.facing.classList.add('hidden');
      }
      return;
    }
    this.facingIcon.style.transform = `rotate(${Math.round(h)}deg)`;
    const exact = ((((h % 360) + 360) % 360) / 22.5);
    const idx = Math.round(exact) % 16;
    if (idx === this.facingIdx) return;
    if (this.facingIdx >= 0) {
      const off = Math.abs(((h - this.facingIdx * 22.5 + 540) % 360) - 180);
      if (off < 11.25 + 4) return;
    }
    this.facingIdx = idx;
    this.facing.classList.remove('hidden');
    this.setText(this.facingText, `Facing ${DIRS16[idx]}`);
  }

  /** Records when the phone was last swung around quickly. */
  private trackMotion(o: OrientationState, now: number): void {
    const m = this.motion;
    if (o.heading !== null && o.pitch !== null && Number.isFinite(m.heading) && now > m.t) {
      const dh = Math.abs(((o.heading - m.heading + 540) % 360) - 180);
      const dp = Math.abs(o.pitch - m.pitch);
      const dt = (now - m.t) / 1000;
      if (dt > 0.03 && (dh + dp) / dt > MOVING_DEG_PER_S) m.movingUntil = now + SETTLE_MS;
    }
    if (o.heading !== null && o.pitch !== null && (!Number.isFinite(m.heading) || now - m.t > 30)) {
      m.heading = o.heading;
      m.pitch = o.pitch;
      m.t = now;
    }
  }

  /** Low-pass for the label: decide whether the candidate view replaces what is on screen. */
  private evaluate(now: number): void {
    if (!this.lastInput) return;
    const { o, t, haveFix } = this.lastInput;
    const c = this.describe(o, t, haveFix);
    // Debounce on WHAT we look at (name/status), never on the numbers: while tilting, the distance text changes
    // on every sample, which used to restart the wait forever so the label only caught up once the phone was still.
    if (c.skey !== this.cand.key) this.cand = { key: c.skey, since: now };
    const s = this.shown;
    const held = now - this.cand.since;
    const moving = now < this.motion.movingUntil;
    let commit = false;
    let wait = 0;
    if (!s) {
      commit = c.kind === 'status' || held >= FIRST_ANSWER_MS;
      if (!commit) wait = FIRST_ANSWER_MS - held;
    } else if (c.skey === s.skey) {
      this.lostSince = 0;
      this.label.classList.remove('stale');
      if (c.key !== s.key) {
        // Same thing, new numbers: refresh at a steady few Hz.
        commit = now - this.lastCommit >= SAME_NAME_MS;
        if (!commit) wait = SAME_NAME_MS - (now - this.lastCommit);
      }
    } else if (s.kind === 'answer' && c.kind === 'status') {
      this.lostSince ||= now;
      this.label.classList.add('stale'); // dim at once: the old answer no longer matches where we aim
      const keep = (moving ? KEEP_MOVING_MS : KEEP_MS) - (now - this.lostSince);
      if (keep <= 0) commit = true;
      else wait = keep;
    } else if (s.kind === 'status' && c.kind === 'answer') {
      commit = held >= FIRST_ANSWER_MS;
      if (!commit) wait = FIRST_ANSWER_MS - held;
    } else {
      commit = held >= DEBOUNCE_MS;
      if (!commit) wait = DEBOUNCE_MS - held;
    }
    if (commit) this.commit(c, now);
    else if (s?.key !== c.key || !s) this.schedule(Math.max(30, wait));
  }

  private schedule(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.evaluate(performance.now());
    }, ms);
  }

  private commit(v: View, now: number): void {
    const prev = this.shown;
    this.shown = v;
    this.lastCommit = now;
    this.lostSince = 0;
    this.label.classList.remove('stale');
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (v.kind === 'answer') {
      const a = v.a;
      const newThing = prev?.kind !== 'answer' || prev.a.name !== a.name;
      this.setText(this.nameText, a.name);
      this.setText(this.distText, a.distanceText);
      this.setText(this.dConf, a.confidence);
      if (this.kindIcon.dataset.icon !== a.icon) {
        this.kindIcon.dataset.icon = a.icon;
        this.kindIcon.replaceChildren(svg(a.icon));
      }
      this.label.classList.toggle('rough', a.rough);
      this.label.setAttribute('aria-label', `${a.name}, ${a.distanceText}${a.rough ? ', rough guess' : ''}. Show details`);
      this.clearBtn.classList.toggle('hidden', a.method !== 'poi');
      this.clearBtn.parentElement?.classList.toggle('has-clear', a.method === 'poi');
      this.clearBtn.setAttribute('aria-label', `Stop following ${a.name}`);
      this.answerEl.classList.remove('hidden');
      this.statusEl.classList.add('hidden');
      if (newThing) {
        this.label.classList.remove('pop');
        void this.label.offsetWidth;
        this.label.classList.add('pop');
      }
      if (prev?.kind !== 'answer') this.showLockedOn();
    } else {
      this.setText(this.statusEl, v.status);
      this.answerEl.classList.add('hidden');
      this.statusEl.classList.toggle('hidden', v.status === '');
      this.hideLockedOn();
    }
    this.answerEl.dataset.method = v.kind === 'answer' ? v.a.method : 'waiting';
    this.announce(v);
    this.onAnswer(this.answer);
  }

  private showLockedOn(): void {
    clearTimeout(this.lockedTimer);
    this.lockedEl.classList.remove('hidden', 'fade');
    this.lockedTimer = setTimeout(() => {
      this.lockedEl.classList.add('fade');
      this.lockedTimer = setTimeout(() => this.lockedEl.classList.add('hidden'), 700);
    }, LOCKED_ON_MS);
  }

  private hideLockedOn(): void {
    clearTimeout(this.lockedTimer);
    this.lockedEl.classList.add('hidden');
  }

  /** Announce when the thing changes or the distance moves by more than 5%, at most once per 2 s. */
  private announce(v: View): void {
    const key = v.kind === 'answer' ? `a:${v.a.name}` : `s:${v.status}`;
    const dist = v.kind === 'answer' ? v.a.distanceM : NaN;
    const a = this.lastAnnounce;
    const now = performance.now();
    const moved = Number.isFinite(dist) && Number.isFinite(a.dist) && Math.abs(dist - a.dist) > 0.05 * a.dist;
    if (key === a.key && !moved) return;
    if (now - a.at < 2000) {
      setTimeout(() => this.shown === v && this.announce(v), 2000 - (now - a.at));
      return;
    }
    this.lastAnnounce = { key, dist, at: now };
    this.targetLive.textContent = v.kind === 'answer' ? `${v.a.name}, ${v.a.distanceText}${v.a.rough ? ', rough guess' : ''}` : v.status;
  }

  private describe(o: OrientationState, t: UiTarget | null, haveFix: boolean): View {
    const status = (s: string): View => {
      this.setText(this.dMethod, '—');
      this.setText(this.dElev, '—');
      this.setText(this.dRange, '—');
      this.setText(this.dSpot, '—');
      return { kind: 'status', status: s, key: `s:${s}`, skey: `s:${s}` };
    };
    if (!haveFix) return status('Finding your location…');
    if (o.heading === null || o.pitch === null) return status('Waiting for the compass…');
    if (o.pitch > 80) return status('Tilt down a little');
    if (o.pitch < -80) return status('Raise your phone a little');
    if (!t) return status(this.coarse ? 'Improving GPS accuracy…' : 'Point at something far away');
    if (t.method === 'none') return status('Tilt down a little');
    const confidence = confidenceWords(t, o.accuracyDeg);
    const rough = confidence === 'Rough guess';
    let name: string;
    let kind: string;
    let icon: string;
    let tall = false;
    let elevationM: number | null = t.method === 'manual' ? null : t.elevation;
    if (t.method === 'poi') {
      [kind, icon, tall] = t.kind ? KIND[t.kind] : ['Place', K_PLACE, false];
      name = t.name;
      if (!t.elevation) elevationM = null; // POI without a known height
    } else if (t.method === 'manual') {
      [name, kind, icon] = ['Your distance', 'Distance you set', K_MANUAL];
    } else {
      const near = poiOnAim(this.pois, this.observer, t);
      if (near) {
        [kind, icon, tall] = KIND[near.kind];
        name = near.name;
        if (near.elev !== undefined) elevationM = near.elev;
      } else if (t.method === 'building') [name, kind, icon] = [t.buildingName ?? 'Building', 'Building', K_BUILDING];
      else if (o.pitch >= 0 && t.distance > 800) [name, kind, icon] = ['Hill or mountain', 'Mountain', K_MOUNTAIN];
      else [name, kind, icon] = ['Ground', 'Ground', K_GROUND];
    }
    tall &&= elevationM !== null;
    const u = t.uncertainty;
    let range = '—';
    if (u && (u.farOpen || Math.abs(u.farDist - u.nearDist) > 1)) {
      range = u.farOpen ? `${formatDistance(u.nearDist)} or more` : rangeText(u.nearDist, u.farDist);
    }
    this.setText(this.dMethod, t.method === 'poi' ? 'known place' : t.method);
    this.setText(this.dElev, t.method === 'manual' ? '—' : `${Math.round(t.elevation)} m`);
    this.setText(this.dRange, range);
    this.setText(this.dSpot, `${t.lat.toFixed(5)}, ${t.lon.toFixed(5)}`);
    const distanceText = rough ? roughDistance(t.distance) : friendlyDistance(t.distance);
    const a: Answer = {
      name,
      kind,
      icon,
      distanceM: t.distance,
      distanceText,
      rough,
      confidence,
      lat: t.lat,
      lon: t.lon,
      elevationM,
      tall,
      method: t.method,
    };
    return { kind: 'answer', a, key: `a:${name}|${distanceText}|${rough}|${t.method === 'poi'}`, skey: `a:${name}|${t.method === 'poi'}` };
  }
}
