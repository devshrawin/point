/**
 * Effective horizontal FOV of the visible part of an `object-fit: cover` video.
 * `fovFullDeg` is the horizontal FOV of the delivered video frame (vw x vh).
 * The frame is scaled by s = max(W/vw, H/vh) and centre-cropped to the W x H pane,
 * so only W/(vw*s) of the frame width stays visible.
 * Returns `fovFullDeg` unchanged when sizes are unknown.
 */
export function effectiveHfov(fovFullDeg: number, vw: number, vh: number, paneW: number, paneH: number): number {
  if (!(vw > 0) || !(vh > 0) || !(paneW > 0) || !(paneH > 0)) return fovFullDeg;
  const s = Math.max(paneW / vw, paneH / vh);
  const visibleFrac = Math.min(1, paneW / (vw * s));
  const half = (fovFullDeg * Math.PI) / 360;
  return (2 * Math.atan(visibleFrac * Math.tan(half)) * 180) / Math.PI;
}
