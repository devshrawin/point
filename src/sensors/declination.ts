import { model } from 'geomagnetism';

/**
 * Magnetic declination in degrees (east positive) from the World Magnetic Model.
 * Returns 0 if the model is unavailable for any reason.
 */
export function getDeclination(lat: number, lon: number, date: Date = new Date()): number {
  try {
    const d = model(date, { allowOutOfBoundsModel: true }).point([lat, lon]).decl;
    return Number.isFinite(d) ? d : 0;
  } catch {
    return 0;
  }
}
