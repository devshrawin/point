// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_MAX_FAILURES, cameraErrorMessage, createCameraSupervisor, pickMainRear, startCamera } from './camera';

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

describe('main lens selection', () => {
  const dev = (...labels: string[]) => labels.map((label, i) => ({ kind: 'videoinput', label, deviceId: `d${i}` }));
  const sets: Record<string, string[]> = {
    'iPhone 13': ['Front Camera', 'Back Camera', 'Back Ultra Wide Camera', 'Back Dual Wide Camera'],
    'iPhone 15 Pro': ['Front Camera', 'Back Ultra Wide Camera', 'Back Camera', 'Back Telephoto Camera', 'Back Triple Camera', 'Back Dual Camera'],
    'iPhone 16 Pro': ['Back Telephoto Camera', 'Back Ultra Wide Camera', 'Back Camera', 'Front Camera', 'Desk View Camera'],
    Pixel: ['camera2 1, facing front', 'camera2 0, facing back', 'camera2 2, facing back'],
    Samsung: ['camera2 1, facing front', 'camera2 2, facing back', 'camera2 0, facing back', 'camera2 3, facing back'],
  };
  for (const [name, labels] of Object.entries(sets)) {
    it(`${name}: picks only the main back camera`, () => {
      const id = pickMainRear(dev(...labels));
      expect(id).not.toBeNull();
      expect(labels[Number(id!.slice(1))]).toMatch(/^Back Camera$|camera2 0, facing back/);
    });
  }
  it('returns null when nothing is clearly main', () => {
    expect(pickMainRear(dev('Back Telephoto Camera', 'Back Ultra Wide Camera', 'Back Dual Camera'))).toBeNull();
  });

  it('switches from a telephoto default to the main camera, but leaves an ordinary default alone', async () => {
    const tele = fakeStream('Back Telephoto Camera', 't');
    const main = fakeStream('Back Camera', 'm');
    const gum = vi.fn().mockResolvedValueOnce(tele).mockResolvedValueOnce(main);
    const enumerate = async () => dev('Back Telephoto Camera', 'Back Camera').map((d, i) => ({ ...d, deviceId: i ? 'm' : 't' }));
    setMedia({ getUserMedia: gum, enumerateDevices: enumerate });
    expect(await startCamera(video())).toBe(main);
    const ok = fakeStream('Back Camera', 'm');
    const gum2 = vi.fn().mockResolvedValue(ok);
    setMedia({ getUserMedia: gum2, enumerateDevices: enumerate });
    expect(await startCamera(video())).toBe(ok);
    expect(gum2).toHaveBeenCalledTimes(1);
    const android = fakeStream('camera2 2, facing back', 'x'); // unknown label: never switch
    setMedia({ getUserMedia: vi.fn().mockResolvedValue(android), enumerateDevices: enumerate });
    expect(await startCamera(video())).toBe(android);
  });
});

describe('createCameraSupervisor', () => {
  afterEach(() => vi.useRealTimers());
  const setup = (results: boolean[]) => {
    vi.useFakeTimers();
    let t = 0;
    let calls = 0;
    const open = vi.fn(async () => results[Math.min(calls++, results.length - 1)]);
    const onGiveUp = vi.fn();
    const sup = createCameraSupervisor({ open, onGiveUp, now: () => t });
    return { open, onGiveUp, sup, adv: async (ms: number) => { t += ms; await vi.advanceTimersByTimeAsync(ms); } };
  };

  it('is single-flight: concurrent requests open once', async () => {
    const { open, sup, adv } = setup([true]);
    sup.request();
    sup.request();
    sup.request();
    await adv(0);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('a stream that dies immediately each time backs off 1, 2, 4 s (not a tight loop)', async () => {
    const { open, sup, adv } = setup([true]);
    sup.request();
    await adv(0);
    expect(open).toHaveBeenCalledTimes(1);
    sup.request(); // died right away
    await adv(500);
    expect(open).toHaveBeenCalledTimes(1);
    await adv(600); // 1 s
    expect(open).toHaveBeenCalledTimes(2);
    sup.request();
    await adv(1900);
    expect(open).toHaveBeenCalledTimes(2);
    await adv(200); // 2 s
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('resets after a 10 s stable stream: the next end reopens immediately', async () => {
    const { open, sup, adv } = setup([true]);
    sup.request();
    await adv(0);
    sup.request();
    await adv(1000);
    expect(open).toHaveBeenCalledTimes(2);
    await adv(11_000);
    sup.request();
    await adv(0);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('gives up after 5 consecutive failures, once; force restarts', async () => {
    const { open, onGiveUp, sup, adv } = setup([false]);
    sup.request();
    await adv(0);
    for (let i = 0; i < 6; i++) await adv(30_000);
    expect(open).toHaveBeenCalledTimes(CAMERA_MAX_FAILURES);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    sup.request();
    await adv(60_000);
    expect(open).toHaveBeenCalledTimes(CAMERA_MAX_FAILURES);
    sup.request({ force: true });
    await adv(0);
    expect(open).toHaveBeenCalledTimes(CAMERA_MAX_FAILURES + 1);
  });

  it('stop() cancels pending retries', async () => {
    const { open, sup, adv } = setup([false]);
    sup.request();
    await adv(0);
    sup.stop();
    await adv(60_000);
    expect(open).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
