export interface Settings {
  /** Calibration offset added to the final heading (degrees). */
  headingOffset: number;
  /** Apply magnetic declination (magnetic -> true north). */
  useDeclination: boolean;
  /** Eye height above ground (m); used when eyeHeightMode is 'manual' (and as fallback without a GPS height). */
  eyeHeight: number;
  /** 'auto' estimates height above ground from GPS altitude; 'manual' uses eyeHeight. */
  eyeHeightMode: 'auto' | 'manual';
  /** Check OSM buildings (Overpass) along the aim, so a building in the way is what you hit (on by default: cities). */
  buildings: boolean;
  /** Horizontal camera field of view (degrees). */
  fov: number;
  /** Calibration offset added to the camera pitch (degrees). */
  pitchOffset: number;
  /** Show OSM points of interest as AR labels. */
  showPois: boolean;
  /** Show sun/moon overlay. */
  showSky: boolean;
  /** Show live aircraft (polls adsb.lol). */
  showAircraft: boolean;
  /** Draw the computed terrain skyline over the camera (computes the horizon on demand). */
  showSkyline: boolean;
  /** CORS proxy for ADS-B data (see proxy/README.md); empty = direct providers only. */
  aircraftProxy: string;
  /** Show the AI "What is that?" button (on by default; nothing is sent until the user accepts the one-time consent dialog). */
  aiIdentify: boolean;
  /** AI identify backend: Claude via proxy, Gemini via proxy, or Gemini direct with the user's own key (key is stored outside settings). */
  identifyProvider: 'claude' | 'gemini' | 'gemini-key';
  /** Optional Gemini model id override (empty = app default). */
  geminiModel: string;
}

export const DEFAULT_SETTINGS: Settings = {
  headingOffset: 0,
  useDeclination: true,
  eyeHeight: 1.6,
  eyeHeightMode: 'auto',
  buildings: true,
  fov: 53,
  pitchOffset: 0,
  showPois: true,
  showSky: true,
  showAircraft: false,
  showSkyline: false,
  aircraftProxy: (import.meta.env.VITE_AIRCRAFT_PROXY as string | undefined) ?? '',
  aiIdentify: true,
  identifyProvider: 'claude',
  geminiModel: '',
};

/** Valid ranges for the numeric settings; stored values outside are clamped (hand-edited / corrupt storage). */
export const SETTINGS_RANGES: Partial<Record<keyof Settings, [number, number]>> = {
  fov: [40, 100],
  eyeHeight: [0, 500],
  headingOffset: [-180, 180],
  pitchOffset: [-45, 45],
};
const MAX_STRING = 300;

const KEY = 'point.settings.v1';
/** Stored schema version. Only keys that differ from the defaults are stored, so changed defaults reach users. */
export const SETTINGS_VERSION = 2;

type Stored = Record<string, unknown>;

function readStored(): Stored | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const o: unknown = JSON.parse(raw);
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Stored) : null;
  } catch {
    return null; // storage unavailable or corrupt
  }
}

export function loadSettings(): Settings {
  const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  const stored = readStored();
  if (!stored) return out as unknown as Settings;
  const migrated: Stored = { ...stored };
  if (migrated.v === undefined) {
    // Legacy blobs persisted the full object, freezing then-current defaults.
    if (migrated.fov === 63) delete migrated.fov;
    if (migrated.aircraftProxy === '') delete migrated.aircraftProxy;
  }
  for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const v = migrated[k];
    if (v === undefined) continue;
    const def = DEFAULT_SETTINGS[k];
    if (typeof v !== typeof def) continue; // wrong type: drop
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    if (k === 'eyeHeightMode' && v !== 'auto' && v !== 'manual') continue;
    if (typeof v === 'string' && v.length > MAX_STRING) continue;
    if (k === 'identifyProvider' && v !== 'claude' && v !== 'gemini' && v !== 'gemini-key') continue;
    const range = SETTINGS_RANGES[k];
    out[k] = range && typeof v === 'number' ? Math.min(range[1], Math.max(range[0], v)) : v;
  }
  return out as unknown as Settings;
}

export function saveSettings(s: Settings): void {
  try {
    const diff: Stored = { v: SETTINGS_VERSION };
    for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
      if (s[k] !== DEFAULT_SETTINGS[k]) diff[k] = s[k];
    }
    localStorage.setItem(KEY, JSON.stringify(diff));
  } catch {
    /* ignore */
  }
}
