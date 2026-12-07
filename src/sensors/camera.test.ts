// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { cameraErrorMessage, startCamera } from './camera';

function fakeStream(label = 'Back Camera', deviceId = 'a'): MediaStream & { stopped: boolean; end: () => void } {
  const listeners: Array<() => void> = [];
  const track = { label, stop: vi.fn(), getSettings: () => ({ deviceId }), addEventListener: (_: string, f: () => void) => listeners.push(f) };
  const s = { getTracks: () => [track], getVideoTracks: () => [track], stopped: false, end: () => listeners.forEach((f) => f()) };
  return s as unknown as MediaStream & { stopped: boolean; end: () => void };
}
function setMedia(m: unknown): void {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: m });
}
const video = (): HTMLVideoElement => ({ srcObject: null, muted: false, playsInline: false, play: () => Promise.resolve() }) as unknown as HTMLVideoElement;

describe('cameraErrorMessage', () => {
  it('gives each failure a recovery step', () => {
    expect(cameraErrorMessage(new DOMException('x', 'NotAllowedError'))).toMatch(/settings.*reload/i);
    expect(cameraErrorMessage(new DOMException('x', 'NotReadableError'))).toMatch(/busy/i);
    expect(cameraErrorMessage(new DOMException('x', 'NotFoundError'))).toMatch(/No camera/);
    expect(cameraErrorMessage(new Error('boom'))).toMatch(/boom/);
  });
});

describe('startCamera', () => {
  it('throws a readable error without mediaDevices (insecure context)', async () => {
    setMedia(undefined);
    await expect(startCamera(video())).rejects.toThrow(/HTTPS/);
  });

  it('asks for the environment-facing camera and maps denial', async () => {
    const gum = vi.fn().mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    setMedia({ getUserMedia: gum });
    await expect(startCamera(video())).rejects.toThrow(/permission denied/i);
    expect(gum.mock.calls[0][0].video.facingMode).toEqual({ ideal: 'environment' });
  });

  it('stops the previous stream when restarted (no leaked camera)', async () => {
    const first = fakeStream();
    const second = fakeStream();
    const gum = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    setMedia({ getUserMedia: gum });
    const v = video();
    await startCamera(v);
    await startCamera(v);
    expect(first.getTracks()[0].stop).toHaveBeenCalled();
    expect(second.getTracks()[0].stop).not.toHaveBeenCalled();
  });

  it('switches off an ultrawide lens to the main rear camera', async () => {
    const ultra = fakeStream('Back Ultra Wide Camera', 'u');
    const main = fakeStream('Back Camera', 'm');
    const gum = vi.fn().mockResolvedValueOnce(ultra).mockResolvedValueOnce(main);
    setMedia({
      getUserMedia: gum,
      enumerateDevices: async () => [
        { kind: 'videoinput', label: 'Back Ultra Wide Camera', deviceId: 'u' },
        { kind: 'videoinput', label: 'Back Camera', deviceId: 'm' },
        { kind: 'videoinput', label: 'Front Camera', deviceId: 'f' },
      ],
    });
    const v = video();
    const s = await startCamera(v);
    expect(s).toBe(main);
    expect(ultra.getTracks()[0].stop).toHaveBeenCalled();
    expect(gum.mock.calls[1][0].video.deviceId).toEqual({ exact: 'm' });
  });

  it('keeps the ultrawide stream if no alternative exists, and reports track end', async () => {
    const ultra = fakeStream('Back Ultra Wide Camera', 'u');
    setMedia({ getUserMedia: vi.fn().mockResolvedValue(ultra), enumerateDevices: async () => [] });
    const onEnded = vi.fn();
    const s = await startCamera(video(), { onEnded });
    expect(s).toBe(ultra);
    (ultra as unknown as { end: () => void }).end();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });
});
