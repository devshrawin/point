/**
 * "More" sheet (design A, state 3): what you are looking at, quick actions, where you are (floor + compass),
 * what to show in view, saved pins / settings, and a collapsed "Technical details" block.
 * refresh() is cheap (text/attribute writes only when values change) so it can run at 4 Hz while open.
 */
import { el, KM_FROM_M } from './dom';
import { disclosure } from './disclosure';
import { createShell, glabel, group, icon, iconBox, setAttr, setHidden, setText, switchRow, type IconName, type SwitchRow } from './sheetKit';
import './more.css'; // after sheetKit so it overrides the shared sheet.css
import type { Settings } from '../state/settings';

export interface MoreTarget {
  name: string;
  /** Plain-language kind shown in the subtitle ("Mountain", "Building", "Lake"…); also picks the icon. */
  kind: string;
  distanceM: number;
  heightM?: number;
  bearingDeg?: number;
  /** Distance is a rough guess: prefixed with "about". */
  rough: boolean;
}

/**
 * Where the floor comes from: 'gps' (sure), 'guess' (low-confidence GPS), 'manual' (set by the user),
 * 'detecting' (auto, still collecting GPS heights), 'none' (auto, but GPS gave nothing usable).
 * When omitted it is derived from auto/confident.
 */
export type HeightState = 'gps' | 'guess' | 'manual' | 'detecting' | 'none';
export interface HeightInfo {
  floor: number;
  heightM: number;
  auto: boolean;
  confident: boolean;
  state?: HeightState;
}

export interface MoreSheetDeps {
  host: HTMLElement;
  getTarget(): MoreTarget | null;
  onMap(): void;
  onSavePin(): void;
  onPhoto(): void;
  onIdentify(): void;
  getHeight(): HeightInfo;
  setFloor(floor: number | 'auto'): void;
  getCompass(): { status: 'good' | 'ok' | 'poor' | 'none'; accuracyDeg: number | null };
  onFixCompass(): void;
  settings: { get(): Settings; set<K extends keyof Settings>(k: K, v: Settings[K]): void };
  getPinCount(): number;
  onPins(): void;
  onSettings(): void;
  /** Optional power-user readouts for the collapsed "Technical details" block (label → value). */
  getTech?(): Record<string, string>;
  /** Optional extra tools, listed under "More tools" when given (keeps the existing e2e ids). */
  onTriangulate?(): void;
  onMeasure?(): void;
  onGallery?(): void;
  onHorizon?(): void;
  /** Aircraft currently in range (null = not loaded / switched off); shown under the Aircraft switch. */
  getAircraftCount?(): number | null;
}

export interface MoreSheet {
  open(): void;
  close(): void;
  isOpen(): boolean;
  refresh(): void;
}

const MAX_FLOOR = 150;
const nf = new Intl.NumberFormat('en-US');

/** "12.4 km", "350 m", "about 12 km". */
export function moreDistance(m: number, rough: boolean): string {
  let s: string;
  if (m < KM_FROM_M) s = `${nf.format(Math.max(10, Math.round(m / 10) * 10))} m`;
  else if (m < 100_000) s = `${(rough && m >= 10_000 ? Math.round(m / 1000) : Math.round(m / 100) / 10).toLocaleString('en-US')} km`;
  else s = `${nf.format(Math.round(m / 1000))} km`;
  return rough ? `about ${s}` : s;
}

/** "Mountain · 2,128 m · 12.4 km away". */
export function targetSubtitle(t: MoreTarget): string {
  const parts = [t.kind.trim()].filter(Boolean);
  if (t.heightM !== undefined && Number.isFinite(t.heightM)) parts.push(`${nf.format(Math.round(t.heightM))} m`);
  parts.push(`${moreDistance(t.distanceM, t.rough)} away`);
  return parts.join(' · ');
}

const KIND_ICONS: [RegExp, IconName, string][] = [
  [/mountain|peak|summit|hill|ridge|terrain|volcano|alp|rock|cliff/i, 'mountain', 'linear-gradient(160deg,#5ad07a,#1f9d55)'],
  [/lake|water|river|sea|bay|pond|glacier/i, 'water', 'linear-gradient(160deg,#64d2ff,#0a84ff)'],
  [/air|plane|flight|helicopter/i, 'plane', 'linear-gradient(160deg,#7d7aff,#5e5ce6)'],
  [/town|city|village|hamlet|suburb|place/i, 'town', 'linear-gradient(160deg,#ffb340,#ff8a00)'],
  [/building|tower|church|house|castle|bridge|mast|landmark|monument/i, 'building', 'linear-gradient(160deg,#8e9bb0,#5d6b82)'],
];
function kindIcon(kind: string): [IconName, string] {
  for (const [re, name, bg] of KIND_ICONS) if (re.test(kind)) return [name, bg];
  return ['pinOutline', 'linear-gradient(160deg,#ff6b61,#e0322a)'];
}

const COMPASS_WORDS: Record<'good' | 'ok' | 'poor' | 'none', [string, string]> = {
  good: ['Compass is working well', 'Names look off? Tap Fix'],
  ok: ['Compass is a bit off', 'Tap Fix to make names line up better'],
  poor: ['Compass needs calibrating', 'Tap Fix and follow the steps'],
  none: ['No compass reading yet', 'Hold your phone up and look around'],
};

export const heightState = (h: HeightInfo): HeightState => h.state ?? (!h.auto ? 'manual' : h.confident ? 'gps' : 'guess');

/** Title + subtitle for the floor row, in plain words ("On floor 13 · 40 m up" / "From GPS"). */
export function heightWords(h: HeightInfo): [string, string] {
  const where = h.floor > 0 ? `On floor ${h.floor} · ${nf.format(Math.round(h.heightM))} m up` : 'On the ground';
  switch (heightState(h)) {
    case 'manual':
      return [where, 'Floor you set'];
    case 'gps':
      return [where, 'From GPS'];
    case 'guess':
      return [where, 'Best guess — tap to set'];
    case 'detecting':
      return ['Detecting your floor…', 'Using GPS height · or set it with − +'];
    case 'none':
      return ["Couldn't detect floor — set it", 'GPS gives no height here · use − +'];
  }
}

let seq = 0;
const setDisabled = (b: HTMLButtonElement, v: boolean): void => {
  if (b.disabled !== v) b.disabled = v;
};

export function createMoreSheet(deps: MoreSheetDeps): MoreSheet {
  const id = ++seq;
  const titleId = `pt-more-title-${id}`;

  // ---- header ----
  const poi = el('span', { class: 'pt-more-poi', 'aria-hidden': 'true' });
  let poiKey = '';
  const title = el('h2', { id: titleId, class: 'pt-more-name' });
  const sub = el('div', { class: 'pt-more-sub', 'data-testid': 'more-sub' });
  const shell = createShell({ testId: 'more-sheet', className: 'pt-more', labelledBy: titleId });
  const close = (): void => shell.hide();
  const closeBtn = el('button', { type: 'button', class: 'pt-more-x', 'aria-label': 'Close', 'data-testid': 'more-close', onclick: close }, icon('close', 'pt-more-xc'));
  const head = el('div', { class: 'pt-sheet-head pt-more-hdr' }, poi, el('div', { class: 'pt-more-htext' }, title, sub), closeBtn);

  /** Close the sheet first (focus returns to the opener), then run the action, so a sheet it opens gets the right opener. */
  const thenClose = (fn: () => void) => (): void => {
    close();
    fn();
  };

  // ---- quick actions ----
  const act = (testId: string, ic: IconName, label: string, fn: () => void): HTMLButtonElement =>
    el('button', { type: 'button', class: 'pt-act', 'data-testid': testId, onclick: fn }, icon(ic, 'pt-act-ic'), el('span', { class: 'pt-act-l' }, label));
  const mapBtn = act('more-map', 'map', 'Map', thenClose(deps.onMap));
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  const saveBtn = act('more-save', 'pinOutline', 'Save pin', () => {
    deps.onSavePin();
    // Stay open (like the prototype): flash the tile and update the pin count.
    saveBtn.classList.add('on');
    setText(saveBtn.querySelector('.pt-act-l') as HTMLElement, 'Saved');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => {
      saveBtn.classList.remove('on');
      setText(saveBtn.querySelector('.pt-act-l') as HTMLElement, 'Save pin');
    }, 1600);
    refresh();
  });
  const photoBtn = act('more-photo', 'camera', 'Photo', thenClose(deps.onPhoto));
  const idBtn = act('more-identify', 'sparkle', "What's that?", thenClose(() => {
    if (deps.settings.get().aiIdentify) deps.onIdentify(); // never run the AI when the user turned it off
  }));
  const acts = el('div', { class: 'pt-acts', role: 'group', 'aria-label': 'Quick actions' }, mapBtn, saveBtn, photoBtn, idBtn);

  // ---- where you are ----
  const hTitle = el('div', { class: 'pt-t', 'data-testid': 'more-height' });
  const hSub = el('span', {});
  const hAuto = el('button', { type: 'button', class: 'pt-more-auto', 'data-testid': 'more-floor-auto', 'aria-label': 'Use automatic floor from GPS', onclick: () => deps.setFloor('auto') }, 'Use auto');
  const hText = el('div', { class: 'pt-grow' }, hTitle, el('div', { class: 'pt-s' }, hSub, hAuto));
  const floorOut = el('span', { class: 'pt-v', 'data-testid': 'more-floor', 'aria-live': 'polite' });
  const minus = el('button', { type: 'button', 'aria-label': 'Lower floor', 'data-testid': 'more-floor-down' }, '−');
  const plus = el('button', { type: 'button', 'aria-label': 'Higher floor', 'data-testid': 'more-floor-up' }, '+');
  minus.addEventListener('click', () => deps.setFloor(Math.max(0, deps.getHeight().floor - 1)));
  plus.addEventListener('click', () => deps.setFloor(Math.min(MAX_FLOOR, deps.getHeight().floor + 1)));
  // "Best guess — tap to set": tapping the text keeps the guessed floor as a manual setting.
  // "Couldn't detect floor — set it": tapping points at the stepper.
  let attnTimer: ReturnType<typeof setTimeout> | undefined;
  hText.addEventListener('click', (e) => {
    const h = deps.getHeight();
    const st = heightState(h);
    if (e.target === hAuto) return;
    if (st === 'guess') deps.setFloor(h.floor);
    else if (st === 'none' || st === 'detecting') {
      stepper.classList.add('pt-attn');
      plus.focus();
      clearTimeout(attnTimer);
      attnTimer = setTimeout(() => stepper.classList.remove('pt-attn'), 1200);
    }
  });
  const stepper = el('div', { class: 'pt-stepper', role: 'group', 'aria-label': 'Floor' }, minus, floorOut, plus);
  const heightRowEl = el('div', { class: 'pt-row' }, iconBox('floors', '#5e5ce6'), hText, stepper);

  const cDot = el('span', { class: 'pt-dot', 'aria-hidden': 'true' });
  const cTitle = el('span', { 'data-testid': 'more-compass' });
  const cSub = el('div', { class: 'pt-s' });
  const fixBtn = el('button', { type: 'button', class: 'pt-pill', 'data-testid': 'more-fix-compass', 'aria-label': 'Fix compass', onclick: thenClose(deps.onFixCompass) }, 'Fix');
  const compassRow = el('div', { class: 'pt-row' }, iconBox('compass', '#ff9f0a'), el('div', { class: 'pt-grow' }, el('div', { class: 'pt-t' }, cDot, cTitle), cSub), fixBtn);

  // ---- show in view ----
  const s0 = deps.settings.get();
  const toggles: [keyof Settings, SwitchRow][] = (
    [
      ['showSky', 'Sun & moon', 'sun', '#ffcc00', 'more-sky'],
      ['showSkyline', 'Mountain outlines', 'outline', '#34c759', 'more-skyline'],
      ['buildings', 'Aim at buildings', 'building2', '#8e8e93', 'more-buildings'],
      ['showPois', 'Nearby place names', 'label', '#0a84ff', 'more-pois'],
      ['showAircraft', 'Aircraft', 'planeSmall', '#5ac8fa', 'more-aircraft'],
    ] as const
  ).map(([key, t, ic, color, testId]) => [
    key,
    switchRow({ title: t, icon: [ic, color], checked: Boolean(s0[key]), testId, onChange: (v) => deps.settings.set(key, v) }),
  ]);

  // ---- bottom tiles ----
  const pinCount = el('span', { 'data-testid': 'more-pin-count' });
  const pinsTile = el('button', { type: 'button', class: 'pt-tile', 'data-testid': 'more-pins', onclick: thenClose(deps.onPins) },
    icon('pinRed'), el('span', { class: 'pt-tile-l' }, 'Saved pins'), el('span', { class: 'pt-tile-n' }, pinCount, icon('chevron')));
  const settingsTile = el('button', { type: 'button', class: 'pt-tile', 'data-testid': 'settings-button', onclick: thenClose(deps.onSettings) },
    icon('gear'), el('span', { class: 'pt-tile-l' }, 'Settings'), el('span', { class: 'pt-tile-n' }, icon('chevron')));

  // ---- optional tools ----
  const tools: HTMLElement[] = [];
  const tool = (fn: (() => void) | undefined, testId: string, ic: IconName, color: string, t: string): void => {
    if (!fn) return;
    tools.push(el('button', { type: 'button', class: 'pt-row pt-navrow', 'data-testid': testId, onclick: thenClose(fn) },
      iconBox(ic, color), el('div', { class: 'pt-grow' }, el('div', { class: 'pt-t' }, t)), icon('chevron', 'pt-chev')));
  };
  tool(deps.onTriangulate, 'more-tri', 'triangle', '#ff375f', 'Find by two spots');
  tool(deps.onMeasure, 'more-measure', 'ruler', '#64d2ff', 'Measure height');
  tool(deps.onGallery, 'more-gallery', 'photos', '#bf5af2', 'Your photos');
  tool(deps.onHorizon, 'more-horizon', 'sunset', '#ff9f0a', 'Horizon & sunset');

  // ---- technical details ----
  const techList = el('dl', { class: 'pt-tech', 'data-testid': 'more-tech' });
  const techRows = new Map<string, HTMLElement>();
  const techBody = el('div', { class: 'pt-disc-body' }, techList);
  const tech = deps.getTech ? disclosure({ label: 'Technical details', content: techBody, testId: 'more-tech-toggle', class: 'pt-disc pt-more-tech' }) : null;
  tech?.toggle.addEventListener('click', () => refreshTech());

  shell.panel.append(
    el('div', { class: 'pt-grab', 'aria-hidden': 'true' }),
    head,
    el('div', { class: 'pt-sheet-body pt-more-body' },
      acts,
      glabel('Where you are'),
      group(heightRowEl, compassRow),
      glabel('Show in view'),
      group(...toggles.map(([, t]) => t.row)),
      el('div', { class: 'pt-tiles' }, pinsTile, settingsTile),
      tools.length ? glabel('More tools') : null,
      tools.length ? group(...tools) : null,
      tech?.root,
    ),
  );
  deps.host.append(shell.root);

  function refreshTech(): void {
    if (!tech || !deps.getTech || techBody.hidden) return;
    const data = deps.getTech();
    const keys = Object.keys(data);
    if (keys.length !== techRows.size || keys.some((k) => !techRows.has(k))) {
      techRows.clear();
      techList.replaceChildren(
        ...keys.map((k) => {
          const dd = el('dd', {});
          techRows.set(k, dd);
          return el('div', { class: 'pt-tech-row' }, el('dt', {}, k), dd);
        }),
      );
    }
    for (const k of keys) setText(techRows.get(k) as HTMLElement, data[k]);
  }

  function refresh(): void {
    const t = deps.getTarget();
    const [ic, bg] = t ? kindIcon(t.kind) : (['reticle', 'rgba(255,255,255,.14)'] as [IconName, string]);
    const key = `${ic}|${bg}`;
    if (key !== poiKey) {
      poiKey = key;
      poi.replaceChildren(icon(ic));
      poi.style.background = bg;
    }
    setText(title, t ? t.name : 'Nothing picked yet');
    setText(sub, t ? targetSubtitle(t) : 'Point at something to see what it is');
    setDisabled(saveBtn, !t);
    const aiOn = deps.settings.get().aiIdentify;
    setHidden(idBtn, !aiOn);
    setAttr(acts, 'data-n', aiOn ? '4' : '3');

    const h = deps.getHeight();
    const [ht, hs] = heightWords(h);
    setText(hTitle, ht);
    setText(hSub, hs);
    setHidden(hAuto, h.auto);
    setText(floorOut, String(h.floor));
    setDisabled(minus, h.floor <= 0);
    setDisabled(plus, h.floor >= MAX_FLOOR);
    const st = heightState(h);
    setAttr(hText, 'data-tap', st === 'guess' || st === 'none' || st === 'detecting' ? 'set' : null);
    setAttr(heightRowEl, 'data-state', st);

    const c = deps.getCompass();
    const [ct, cs] = COMPASS_WORDS[c.status];
    setText(cTitle, ct);
    setText(cSub, cs);
    setAttr(cDot, 'data-s', c.status);

    const s = deps.settings.get();
    for (const [k, sw] of toggles) {
      sw.set(Boolean(s[k]));
      if (k === 'showAircraft') {
        const n = s.showAircraft ? deps.getAircraftCount?.() ?? null : null;
        setText(sw.sub, n === null ? '' : n === 0 ? 'No aircraft nearby' : `${n} aircraft nearby`);
        setHidden(sw.sub, n === null);
      }
    }
    const n = deps.getPinCount();
    setText(pinCount, String(n));
    setAttr(pinsTile, 'aria-label', `Saved pins, ${n}`);
    refreshTech();
  }

  return {
    open() {
      if (shell.isOpen()) return;
      tech?.setOpen(false); // Technical details start collapsed every time
      refresh();
      shell.show();
    },
    close,
    isOpen: () => shell.isOpen(),
    refresh() {
      if (shell.isOpen()) refresh();
    },
  };
}
