/** Shared types for the Capture feature. */

export interface CaptureLabel {
  /** Pane (CSS pixel) coordinates of the label anchor (top-left of the pill). */
  x: number;
  y: number;
  text: string;
  sub?: string;
  kind: 'poi' | 'aircraft' | 'sun' | 'moon' | 'other';
}

export interface CaptureInfo {
  me: { lat: number; lon: number; altM?: number };
  target?: {
    lat: number;
    lon: number;
    distanceM: number;
    nearM?: number;
    farM?: number;
    method: string;
    elevationM?: number;
  };
  /** True heading, degrees clockwise from north. */
  heading: number;
  /** True when the heading is known to be unreliable (e.g. uncalibrated compass); GPSImgDirection is then omitted. */
  headingUnreliable?: boolean;
  pitch: number;
  /** Capture time (ms since epoch). */
  time: number;
}

/** Serializable metadata stored with each shot. */
export type CaptureMeta = CaptureInfo;

export interface CaptureLayers {
  /** Existing sky canvas element; drawn stretched over the pane. Optional. */
  skyCanvas?: HTMLCanvasElement | null;
  labels?: CaptureLabel[];
}

export interface CaptureShot {
  id: string;
  blob: Blob;
  thumbBlob: Blob;
  createdAt: number;
  meta: CaptureMeta;
}

/** A shot without its full-size blob (what the gallery grid needs). */
export type ShotSummary = Omit<CaptureShot, 'blob'>;
