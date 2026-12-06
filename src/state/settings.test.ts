import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from './settings';

const KEY = 'point.settings.v1';
let store: Record<string, string>;
beforeEach(() => {
  store = {};
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (k in store ? store[k]! : null),
    setItem: (k: string, v: string) => void (store[k] = v),
    removeItem: (k: string) => void delete store[k],
  } as Storage;
});

describe('settings persistence', () => {
  it('returns defaults with nothing stored', () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });
  it('stores only keys that differ from defaults, plus version', () => {
    saveSettings({ ...DEFAULT_SETTINGS, showAircraft: true });
    expect(JSON.parse(store[KEY]!)).toEqual({ v: 2, showAircraft: true });
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, showAircraft: true });
  });
  it('drops wrong-typed stored values', () => {
    store[KEY] = JSON.stringify({ v: 2, aircraftProxy: 5, fov: 'x', showSky: 'no', eyeHeight: 1.8 });
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, eyeHeight: 1.8 });
  });
  it('migrates legacy unversioned blobs', () => {
    store[KEY] = JSON.stringify({ ...DEFAULT_SETTINGS, fov: 63, aircraftProxy: '', showPois: false });
    const s = loadSettings();
    expect(s.fov).toBe(DEFAULT_SETTINGS.fov);
    expect(s.aircraftProxy).toBe(DEFAULT_SETTINGS.aircraftProxy);
    expect(s.showPois).toBe(false);
  });
  it('keeps a legacy non-default fov', () => {
    store[KEY] = JSON.stringify({ fov: 70 });
    expect(loadSettings().fov).toBe(70);
  });
  it('defaults eyeHeightMode to auto, stores manual sparsely and keeps old eyeHeight', () => {
    store[KEY] = JSON.stringify({ v: 2, eyeHeight: 4.5 });
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, eyeHeight: 4.5, eyeHeightMode: 'auto' });
    saveSettings({ ...DEFAULT_SETTINGS, eyeHeightMode: 'manual', eyeHeight: 40.5 });
    expect(JSON.parse(store[KEY]!)).toEqual({ v: 2, eyeHeightMode: 'manual', eyeHeight: 40.5 });
    expect(loadSettings().eyeHeightMode).toBe('manual');
    store[KEY] = JSON.stringify({ v: 2, eyeHeightMode: 'sideways' });
    expect(loadSettings().eyeHeightMode).toBe('auto');
  });
  it('survives corrupt JSON', () => {
    store[KEY] = '{nope';
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });
});
