export interface CameraOptions {
  /** Called when a video track ends on its own (camera taken by a call, unplugged, OS revoked it). */
  onEnded?: () => void;
}

/** Plain-language camera failure, each with something the user can do about it. */
export function cameraErrorMessage(e: unknown): string {
  const name = e instanceof DOMException || (e && typeof e === 'object' && 'name' in e) ? String((e as { name: unknown }).name) : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Camera permission denied. Allow camera access for this site in your browser or phone settings, then reload.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'No camera found on this device. You can still use the map and manual controls.';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'The camera is busy or unavailable. Close other apps using it (calls, other camera apps), then reload.';
    default:
      return `Camera failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function stopStream(s: MediaProvider | null): void {
  if (s && 'getTracks' in s) (s as MediaStream).getTracks().forEach((t) => t.stop());
}

/** Lenses whose field of view breaks the FOV assumption (ultrawide, telephoto, macro) and multi-lens virtual cameras. */
const NOT_MAIN = /ultra|0\.5\s*x|wide-angle|tele|zoom|macro|dual|triple|\b[235]x\b/i;
/** Safari: "Back Camera"; Android Chrome: "camera2 0, facing back" (id 0 is the main lens by convention). */
const MAIN_LABEL = /^(?:back|rear)(?: main)? camera$|^camera2? 0, facing back$/i;

/** True when the label clearly names the main rear lens. */
export function isMainRearLabel(label: string): boolean {
  const l = label.trim();
  return MAIN_LABEL.test(l) && !NOT_MAIN.test(l);
}

/** Picks the main rear camera, or null when none is clearly main. Exported for tests. */
export function pickMainRear(devices: Array<{ kind: string; label: string; deviceId: string }>): string | null {
  return devices.find((d) => d.kind === 'videoinput' && isMainRearLabel(d.label))?.deviceId ?? null;
}

/**
 * If the default environment-facing stream is clearly an ultrawide or telephoto lens (its field of view breaks
 * the FOV assumption), switch to the clearly-main rear camera. Never switches from an unknown/ordinary label, and
 * never to an ambiguous candidate. Best effort: returns the original stream on any problem.
 */
async function preferMainLens(stream: MediaStream): Promise<MediaStream> {
  try {
    const track = stream.getVideoTracks()[0];
    if (!track || !NOT_MAIN.test(track.label)) return stream;
    const id = pickMainRear(await navigator.mediaDevices.enumerateDevices());
    if (!id || id === track.getSettings().deviceId) return stream;
    const alt = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: id } }, audio: false });
    stopStream(stream);
    return alt;
  } catch {
    return stream;
  }
}

/** Starts the rear camera in the given <video>. Throws with a user-readable message. */
export async function startCamera(video: HTMLVideoElement, opts: CameraOptions = {}): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Camera API unavailable (needs HTTPS and a supported browser)');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
  } catch (e) {
    throw new Error(cameraErrorMessage(e));
  }
  stream = await preferMainLens(stream);
  // Never leak the previous stream (a second start while the first is still live, e.g. quick background/foreground).
  const prev = video.srcObject;
  if (prev && prev !== stream) stopStream(prev);
  if (opts.onEnded) {
    const t = stream.getVideoTracks()[0];
    t?.addEventListener('ended', () => opts.onEnded?.(), { once: true });
  }
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => undefined); // autoplay is already allowed after the Start gesture
  return stream;
}

export const CAMERA_BACKOFF_BASE_MS = 1000;
export const CAMERA_BACKOFF_MAX_MS = 30_000;
/** A stream that lived this long counts as healthy: the failure counter resets. */
export const CAMERA_STABLE_MS = 10_000;
export const CAMERA_MAX_FAILURES = 5;

export interface CameraSupervisor {
  /** Ask for a (re)open: from a track `ended` event or the page coming to the foreground. Safe to call repeatedly. */
  request(opts?: { force?: boolean }): void;
  stop(): void;
}

/**
 * Single-flight, backed-off camera reopening. `open` resolves true on success. A stream that dies within
 * CAMERA_STABLE_MS of opening (another app grabbing the camera) counts as a failure, so a tug of war cannot become a
 * getUserMedia loop. Delays: immediate, 1 s, 2 s, 4 s ... capped at 30 s; after CAMERA_MAX_FAILURES in a row it
 * gives up (onGiveUp, once) until request({force:true}) (a deliberate foreground) starts over.
 */
export function createCameraSupervisor(o: {
  open: () => Promise<boolean>;
  onGiveUp: () => void;
  now?: () => number;
}): CameraSupervisor {
  const now = o.now ?? ((): number => Date.now());
  let failures = 0;
  let inflight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let openedAt = -Infinity;
  let gaveUp = false;
  let stopped = false;

  const delay = (): number => (failures === 0 ? 0 : Math.min(CAMERA_BACKOFF_MAX_MS, CAMERA_BACKOFF_BASE_MS * 2 ** (failures - 1)));

  const run = async (): Promise<void> => {
    timer = null;
    if (stopped) return;
    inflight = true;
    let ok = false;
    try {
      ok = await o.open();
    } catch {
      ok = false;
    }
    inflight = false;
    if (stopped) return;
    if (ok) {
      openedAt = now();
      return;
    }
    failures++;
    schedule();
  };

  const schedule = (): void => {
    if (failures >= CAMERA_MAX_FAILURES) {
      if (!gaveUp) {
        gaveUp = true;
        o.onGiveUp();
      }
      return;
    }
    timer = setTimeout(() => void run(), delay());
  };

  return {
    request(opts = {}) {
      if (stopped) return;
      if (opts.force) {
        failures = 0;
        gaveUp = false;
        openedAt = -Infinity;
      }
      if (inflight || timer !== null || gaveUp) return;
      // A stream that ended soon after we opened it is a failure of the open, however it ended.
      if (now() - openedAt >= CAMERA_STABLE_MS) failures = 0;
      else if (openedAt > -Infinity) failures++;
      openedAt = -Infinity;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
