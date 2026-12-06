// Bring-your-own Gemini key. Stored ONLY in this device's localStorage under its own key:
// never part of Settings (which is persisted/diffed elsewhere), never logged, never sent anywhere but Google.

export const GEMINI_KEY_STORAGE = 'point.identify.geminiKey';

export function getGeminiKey(): string {
  try {
    return localStorage.getItem(GEMINI_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export function setGeminiKey(key: string): void {
  try {
    const k = key.trim();
    if (k) localStorage.setItem(GEMINI_KEY_STORAGE, k);
    else localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch {
    /* storage unavailable */
  }
}

export function clearGeminiKey(): void {
  setGeminiKey('');
}

/** e.g. "AIza…x9Zq" — never reveals the middle. */
export function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return '';
  return k.length <= 10 ? '••••' : `${k.slice(0, 4)}…${k.slice(-4)}`;
}

export const KEY_WARNING = 'Key stays on this phone and is sent only to Google. Anyone with this phone can use it. Set a usage limit in Google AI Studio.';
