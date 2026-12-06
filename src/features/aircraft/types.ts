export interface Aircraft {
  /** ICAO 24-bit hex address, lowercase. */
  id: string;
  callsign?: string;
  lat: number;
  lon: number;
  /** Altitude in metres above mean sea level (geometric preferred, else barometric). */
  altM: number;
  trackDeg?: number;
  speedMps?: number;
  vertRateMps?: number;
  /** ICAO type designator, e.g. A320. */
  type?: string;
  reg?: string;
  squawk?: string;
  onGround: boolean;
  /** Epoch ms of the position fix. */
  lastSeenTs: number;
}

export interface Observer {
  lat: number;
  lon: number;
  /** Eye elevation above MSL in metres. */
  eyeElev: number;
}

export interface Pose {
  /** Compass heading of the camera axis, degrees clockwise from north. */
  heading: number;
  /** Camera axis elevation above horizon, degrees (up positive). */
  pitch: number;
  /** Roll about the camera axis, degrees (positive = clockwise as seen from behind the device). */
  roll: number;
}

export interface CameraInfo {
  hfovDeg: number;
  width: number;
  height: number;
}
