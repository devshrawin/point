import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorker, SYSTEM_PROMPT as WORKER_PROMPT } from '../../../proxy/worker.js';
import { identifyTarget, IdentifyError } from './identify';
import type { IdentifyContext } from './context';
import { SYSTEM_PROMPT, DEFAULT_GEMINI_MODEL, geminiBody, geminiUrl, parseAnswer, parseGeminiResponse, validModelId } from './shared';
import { GEMINI_KEY_STORAGE, clearGeminiKey, getGeminiKey, maskKey, setGeminiKey } from './geminiKey';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../../state/settings';

const ORIGIN = 'https://point.example';
const JPEG = btoa('\xff\xd8\xff\xe0' + 'A'.repeat(120));
const FAKE_KEY = 'AIzaFAKEFAKEFAKE-test-key-0000';
const answer = { name: 'Eiffel Tower', kind: 'tower', confidence: 0.9, summary: 'A tower.', facts: ['f1'], usedContext: ['heading'] };
const gemOk = (text = JSON.stringify(answer)) => Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] });
const ctx = { user: { lat: 50, lon: 10 }, heading: 12, pois: [], localTime: 'now' } as IdentifyContext;
let n = 0;
const req = (body: unknown) =>
  new Request('https://w.dev/identify', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': `10.9.0.${++n}` },
    body: JSON.stringify(body),
  });

describe('shared prompt/parsing', () => {
  it('client and worker use the identical system prompt', () => {
    expect(SYSTEM_PROMPT).toBe(WORKER_PROMPT);
  });
  it('model id validation + url', () => {
    expect(validModelId('gemini-3.8-flash')).toBe('gemini-3.8-flash');
    expect(validModelId('a/b?x=1')).toBeNull();
    expect(geminiUrl('../evil')).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
    expect(geminiUrl('gemini-3.6-flash')).toContain('/gemini-3.6-flash:generateContent');
  });
  it('body has inline jpeg, json mime, thinking only for gemini 3+', () => {
    const b = geminiBody('QUJD', ctx) as any;
    expect(b.contents[0].parts[1]).toEqual({ inline_data: { mime_type: 'image/jpeg', data: 'QUJD' } });
    expect(b.generationConfig.responseMimeType).toBe('application/json');
    expect(b.generationConfig.thinkingConfig).toBeDefined();
    expect((geminiBody('QUJD', ctx, 'gemini-2.5-flash-lite') as any).generationConfig.thinkingConfig).toBeUndefined();
  });
  it('parseAnswer falls back to plain text and clamps', () => {
    expect(parseAnswer('just words').summary).toBe('just words');
    expect(parseAnswer('```json\n{"summary":"s","confidence":5}\n```').confidence).toBe(1);
  });
  it('parseGeminiResponse: ok, blocked, empty', () => {
    expect(parseGeminiResponse(JSON.parse(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] })))).toEqual(answer);
    expect(parseGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' } })?.summary).toMatch(/declined/);
    expect(parseGeminiResponse({ candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] })?.summary).toMatch(/ran out/);
    expect(parseGeminiResponse({})).toBeNull();
  });
  it('Claude-path answer text and Gemini text parse to identical objects', () => {
    const text = JSON.stringify(answer);
    expect(parseGeminiResponse({ candidates: [{ content: { parts: [{ text }] } }] })).toEqual(parseAnswer(text));
  });
});

describe('direct Gemini (browser)', () => {
  const run = (fetch: typeof globalThis.fetch, extra = {}) =>
    identifyTarget({ proxyUrl: '', provider: 'gemini-key', geminiKey: FAKE_KEY, image: 'QUJD', context: ctx, fetch, ...extra });
  const kind = async (p: Promise<unknown>) => p.then(() => null, (e: IdentifyError) => e);

  it('calls Google with the key in a header only (never URL/body)', async () => {
    const f = vi.fn(async () => gemOk());
    expect(await run(f as never)).toEqual(answer);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(geminiUrl());
    expect(url).not.toContain(FAKE_KEY);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(FAKE_KEY);
    expect(init.body as string).not.toContain(FAKE_KEY);
  });
  it('uses model override', async () => {
    const f = vi.fn(async () => gemOk());
    await run(f as never, { geminiModel: 'gemini-3.6-flash' });
    expect((f.mock.calls[0] as unknown as [string])[0]).toContain('gemini-3.6-flash');
  });
  it('friendly no-config error without key', async () => {
    const e = await kind(run(vi.fn() as never, { geminiKey: '' }));
    expect(e?.kind).toBe('no-proxy');
    expect(e?.message).toBe('Add a Gemini key or proxy in Settings to use Identify');
  });
  it('429 rate-limited, 403 fixed message without echoing Google text', async () => {
    const r = await kind(run((async () => new Response('{}', { status: 429, headers: { 'Retry-After': '5' } })) as never));
    expect(r?.kind).toBe('rate-limited');
    expect(r?.retryAfterSec).toBe(5);
    const f = await kind(run((async () => Response.json({ error: { message: `bad ${FAKE_KEY}` } }, { status: 403 })) as never));
    expect(f?.kind).toBe('upstream');
    expect(f?.message).not.toContain(FAKE_KEY);
  });
  it('network error, abort and timeout', async () => {
    expect((await kind(run((async () => { throw new TypeError('x'); }) as never)))?.message).toBe('Could not reach Google');
    const ac = new AbortController();
    const slow = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('a', 'AbortError'))))) as never;
    const p = kind(run(slow, { signal: ac.signal }));
    ac.abort();
    expect((await p)?.kind).toBe('aborted');
    vi.useFakeTimers();
    const t = kind(run(slow));
    await vi.advanceTimersByTimeAsync(46_000);
    expect((await t)?.message).toBe('Timed out');
    vi.useRealTimers();
  });
  it('proxy mode with provider gemini forwards provider field', async () => {
    const f = vi.fn(async () => Response.json(answer));
    await identifyTarget({ proxyUrl: 'https://w.dev', provider: 'gemini', image: 'QUJD', context: ctx, fetch: f as never });
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).provider).toBe('gemini');
  });
});

describe('key storage', () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  });
  it('stores under its own key, masks, clears, and never leaks into settings', () => {
    setGeminiKey(`  ${FAKE_KEY} `);
    expect(getGeminiKey()).toBe(FAKE_KEY);
    expect(maskKey(FAKE_KEY)).not.toContain('FAKEFAKE');
    saveSettings({ ...DEFAULT_SETTINGS, identifyProvider: 'gemini-key', aiIdentify: true });
    expect(localStorage.getItem('point.settings.v1')).not.toContain(FAKE_KEY);
    expect(JSON.stringify(loadSettings())).not.toContain(FAKE_KEY);
    expect(loadSettings().identifyProvider).toBe('gemini-key');
    clearGeminiKey();
    expect(localStorage.getItem(GEMINI_KEY_STORAGE)).toBeNull();
  });
});

describe('worker gemini provider', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const claude = { messages: { create: vi.fn() }, beta: { messages: { create: vi.fn() } } };
  const worker = createWorker({ createClient: () => claude as never });
  const env = { ALLOWED_ORIGINS: ORIGIN, GEMINI_API_KEY: 'g-test' };
  beforeEach(() => {
    fetchMock = vi.fn(async () => gemOk());
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('calls generateContent with header key, inline jpeg, same prompt; same result shape', async () => {
    const r = await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(answer);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('g-test');
    expect(url).not.toContain('g-test');
    const b = JSON.parse(init.body as string);
    expect(b.system_instruction.parts[0].text).toBe(WORKER_PROMPT);
    expect(b.contents[0].parts.find((p: any) => p.inline_data).inline_data).toEqual({ mime_type: 'image/jpeg', data: JPEG });
    expect(claude.messages.create).not.toHaveBeenCalled();
  });
  it('IDENTIFY_PROVIDER default and GEMINI_MODEL override (invalid ignored)', async () => {
    await worker.fetch(req({ image: JPEG, context: ctx }), { ...env, IDENTIFY_PROVIDER: 'gemini', GEMINI_MODEL: 'gemini-3.6-flash' });
    expect(fetchMock.mock.calls[0][0]).toContain('/gemini-3.6-flash:');
    await worker.fetch(req({ image: JPEG, context: ctx }), { ...env, IDENTIFY_PROVIDER: 'gemini', GEMINI_MODEL: 'x/../y' });
    expect(fetchMock.mock.calls[1][0]).toContain(`/${DEFAULT_GEMINI_MODEL}:`);
  });
  it('400 when the requested provider key is missing; 400 for unknown provider', async () => {
    const a = await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), { ALLOWED_ORIGINS: ORIGIN, ANTHROPIC_API_KEY: 'k' });
    expect(a.status).toBe(400);
    expect((await a.json()).error).toMatch(/GEMINI_API_KEY/);
    const b = await worker.fetch(req({ image: JPEG, context: ctx, provider: 'claude' }), env);
    expect(b.status).toBe(400);
    expect((await worker.fetch(req({ image: JPEG, context: ctx, provider: 'openai' }), env)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('keeps origin allowlist and body validation', async () => {
    const bad = new Request('https://w.dev/identify', { method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
    expect((await worker.fetch(bad, env)).status).toBe(403);
    expect((await worker.fetch(req({ image: 'nope', context: ctx, provider: 'gemini' }), env)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('maps upstream errors without leaking', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '8' } }));
    const r1 = await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env);
    expect(r1.status).toBe(429);
    expect(r1.headers.get('Retry-After')).toBe('8');
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'API key not valid g-test' } }, { status: 400 }));
    const r2 = await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env);
    expect(r2.status).toBe(502);
    expect(await r2.text()).not.toContain('g-test');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    expect((await (await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env)).json()).error).toBe('upstream auth error');
    fetchMock.mockRejectedValueOnce(new TypeError('boom'));
    expect((await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env)).status).toBe(502);
  });
  it('safety block and non-JSON text', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ promptFeedback: { blockReason: 'SAFETY' } }));
    expect((await (await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env)).json()).summary).toMatch(/declined/);
    fetchMock.mockResolvedValueOnce(gemOk('plain words'));
    const j = await (await worker.fetch(req({ image: JPEG, context: ctx, provider: 'gemini' }), env)).json();
    expect(j).toMatchObject({ name: null, summary: 'plain words' });
  });
});
