export interface Settings {
  /** Calibration offset added to the final heading (degrees). */
  headingOffset: number;
  /** Apply magnetic declination (magnetic -> true north). */
  useDeclination: boolean;
  /** Eye height above ground (m). */
  eyeHeight: number;
  /** Check OSM buildings (Overpass) within ~2 km. */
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
}

export const DEFAULT_SETTINGS: Settings = {
  headingOffset: 0,
  useDeclination: true,
  eyeHeight: 1.6,
  buildings: false,
  fov: 63,
  pitchOffset: 0,
  showPois: true,
  showSky: true,
  showAircraft: false,
};

const KEY = 'point.settings.v1';

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    /* storage unavailable or corrupt: use defaults */
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}
