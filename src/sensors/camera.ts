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

const ULTRAWIDE = /ultra|0\.5x/i;

/**
 * If the browser handed us an ultrawide lens (its field of view breaks the FOV assumption), switch to
 * another rear camera. Best effort: returns the original stream on any problem.
 */
async function preferMainLens(stream: MediaStream): Promise<MediaStream> {
  try {
    const track = stream.getVideoTracks()[0];
    if (!track || !ULTRAWIDE.test(track.label)) return stream;
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && /back|rear|environment/i.test(d.label) && !ULTRAWIDE.test(d.label));
    const pick = devices[0];
    if (!pick || pick.deviceId === track.getSettings().deviceId) return stream;
    const alt = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: pick.deviceId } }, audio: false });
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
