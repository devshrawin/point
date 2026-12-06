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
  /** Draw the computed terrain skyline over the camera (computes the horizon on demand). */
  showSkyline: boolean;
  /** CORS proxy for ADS-B data (see proxy/README.md); empty = direct providers only. */
  aircraftProxy: string;
  /** Opt-in AI "What is that?" (sends camera frame + location to your proxy, which calls Anthropic). */
  aiIdentify: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  headingOffset: 0,
  useDeclination: true,
  eyeHeight: 1.6,
  buildings: false,
  fov: 53,
  pitchOffset: 0,
  showPois: true,
  showSky: true,
  showAircraft: false,
  showSkyline: false,
  aircraftProxy: (import.meta.env.VITE_AIRCRAFT_PROXY as string | undefined) ?? '',
  aiIdentify: false,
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
