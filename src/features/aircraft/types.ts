export interface Aircraft {
  /** ICAO 24-bit hex address, lowercase. */
  id: string;
  callsign?: string;
  lat: number;
  lon: number;
  /** Altitude in metres above mean sea level (geometric preferred, else barometric). */
  altM: number;
  /** True while `altM` is WGS84-ellipsoidal (readsb alt_geom, OpenSky geo_altitude); the controller converts it to MSL. */
  altEllipsoidal?: boolean;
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
  /** Roll about the camera axis, degrees (positive = right edge up, as in src/sensors/pose.ts). */
  roll: number;
}

export interface CameraInfo {
  hfovDeg: number;
  width: number;
  height: number;
}
