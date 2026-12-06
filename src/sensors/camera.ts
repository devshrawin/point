/** Starts the rear camera in the given <video>. Throws with a user-readable message. */
export async function startCamera(video: HTMLVideoElement): Promise<MediaStream> {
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
    const name = e instanceof DOMException ? e.name : '';
    if (name === 'NotAllowedError') throw new Error('Camera permission denied');
    if (name === 'NotFoundError') throw new Error('No camera found');
    throw new Error(`Camera failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => undefined); // autoplay is already allowed after the Start gesture
  return stream;
}
