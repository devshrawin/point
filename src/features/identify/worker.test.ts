import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Anthropic, createWorker } from '../../../proxy/worker.js';

const ORIGIN = 'https://point.example';
// "\xff\xd8\xff\xe0" + padding, base64
const JPEG = btoa('\xff\xd8\xff\xe0' + 'A'.repeat(120));
const ctx = { user: { lat: 50, lon: 10 }, heading: 12, pois: [{ name: 'Tower', distanceM: 900, bearingDeg: 10 }], localTime: '2026-12-06 14:05' };
let n = 0;
const env = { ALLOWED_ORIGINS: ORIGIN, ANTHROPIC_API_KEY: 'sk-test' };

function req(body: unknown, init: { origin?: string | null; ip?: string; type?: string } = {}) {
  const h: Record<string, string> = { 'content-type': init.type ?? 'application/json', 'CF-Connecting-IP': init.ip ?? `10.0.0.${++n}` };
  if (init.origin !== null) h.Origin = init.origin ?? ORIGIN;
  return new Request('https://w.dev/identify', { method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body) });
}
type Params = Record<string, any>;
const msg = (text: string, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text }] });

let plain: ReturnType<typeof vi.fn>;
let beta: ReturnType<typeof vi.fn>;
let worker: ReturnType<typeof createWorker>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  plain = vi.fn();
  beta = vi.fn();
  worker = createWorker({ createClient: () => ({ messages: { create: plain as never }, beta: { messages: { create: beta as never } } }) });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const sentParams = (model?: string): Params => {
  const m = model === 'claude-haiku-5-5' || (model && !/opus|sonnet/.test(model)) ? plain : beta;
  return m.mock.calls[0][0];
};
const ok = '{"name":null,"summary":"?"}';

describe('POST /identify', () => {
  it('403 when ALLOWED_ORIGINS is unset', async () => {
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), { ANTHROPIC_API_KEY: 'k' });
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('configure ALLOWED_ORIGINS');
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(beta).not.toHaveBeenCalled();
  });
  it('403 for a foreign origin', async () => {
    const r = await worker.fetch(req({ image: JPEG, context: ctx }, { origin: 'https://evil.example' }), env);
    expect(r.status).toBe(403);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
  it('413 for an oversize chunked body without content-length', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(256 * 1024));
    let sent = 0;
    const stream = new ReadableStream({
      pull(c) {
        if (sent++ >= 8) return c.close();
        c.enqueue(chunk);
      },
    });
    const r = new Request('https://w.dev/identify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': `10.1.0.${++n}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect((await worker.fetch(r, env)).status).toBe(413);
    expect(beta).not.toHaveBeenCalled();
  });
  it('400 for bad image / context / json, 415 for content-type', async () => {
    const bad = async (b: unknown, t?: string) => (await worker.fetch(req(b, { type: t }), env)).status;
    expect(await bad({ image: btoa('not a jpeg'.repeat(10)), context: ctx })).toBe(400);
    expect(await bad({ image: 'data:image/jpeg;base64,' + JPEG, context: ctx })).toBe(400);
    expect(await bad({ image: JPEG, context: { ...ctx, user: { lat: 99, lon: 0 } } })).toBe(400);
    expect(await bad({ image: JPEG, context: { ...ctx, heading: 'x' } })).toBe(400);
    expect(await bad('{nope')).toBe(400);
    expect(await bad({ image: JPEG, context: ctx }, 'text/plain')).toBe(415);
    expect(beta).not.toHaveBeenCalled();
  });
  it('413 for oversize body', async () => {
    const big = JSON.stringify({ image: JPEG, context: ctx, pad: 'x'.repeat(1.6 * 1024 * 1024) });
    expect((await worker.fetch(req(big), env)).status).toBe(413);
  });
  it('200 happy path on default model (opus): no thinking, effort low, betas + fallbacks', async () => {
    beta.mockResolvedValue(msg(JSON.stringify({ name: 'Tower', kind: 'landmark', confidence: 0.9, summary: 'A tower.', facts: ['a', 'b', 'c'], usedContext: ['poi:Tower'] })));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(200);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(await r.json()).toEqual({ name: 'Tower', kind: 'landmark', confidence: 0.9, summary: 'A tower.', facts: ['a', 'b'], usedContext: ['poi:Tower'] });
    expect(plain).not.toHaveBeenCalled();
    const sent = beta.mock.calls[0][0] as Params;
    expect(sent.model).toBe('claude-opus-5-5');
    expect(sent.max_tokens).toBe(2000);
    expect('thinking' in sent).toBe(false);
    expect(sent.output_config).toEqual({ effort: 'low' });
    expect(sent.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(sent.fallbacks).toBe('default');
    for (const k of ['temperature', 'top_p', 'top_k']) expect(k in sent).toBe(false);
    expect(sent.messages[0].content[0]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG } });
    expect(sent.messages[0].content[1].text).toContain('"Tower"');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('haiku: thinking disabled, effort low, 600 tokens, no fallbacks/beta', async () => {
    plain.mockResolvedValue(msg(ok));
    await worker.fetch(req({ image: JPEG, context: ctx }), { ...env, IDENTIFY_MODEL: 'claude-haiku-5-5' });
    const sent = sentParams('claude-haiku-5-5');
    expect(sent).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 600, thinking: { type: 'disabled' }, output_config: { effort: 'low' } });
    expect('fallbacks' in sent).toBe(false);
    expect('betas' in sent).toBe(false);
    expect(beta).not.toHaveBeenCalled();
  });
  it('sonnet: between_tools thinking, effort low, 1000 tokens, fallbacks', async () => {
    beta.mockResolvedValue(msg(ok));
    await worker.fetch(req({ image: JPEG, context: ctx }), { ...env, IDENTIFY_MODEL: 'claude-sonnet-5-5' });
    expect(beta.mock.calls[0][0]).toMatchObject({
      model: 'claude-sonnet-5-5',
      max_tokens: 1000,
      thinking: { type: 'between_tools' },
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
  });
  it('other models: no thinking/effort, 1000 tokens', async () => {
    plain.mockResolvedValue(msg(ok));
    await worker.fetch(req({ image: JPEG, context: ctx }), { ...env, IDENTIFY_MODEL: 'claude-other-1' });
    const sent = plain.mock.calls[0][0] as Params;
    expect(sent.max_tokens).toBe(1000);
    for (const k of ['thinking', 'output_config', 'fallbacks', 'betas']) expect(k in sent).toBe(false);
  });
  it('parse-failure fallback', async () => {
    beta.mockResolvedValue(msg('Looks like a church, not sure.'));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: null, summary: 'Looks like a church, not sure.' });
  });
  it('refusal stop_reason gives polite null answer', async () => {
    beta.mockResolvedValue({ stop_reason: 'refusal', content: [] });
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: null, confidence: 0, summary: expect.stringContaining('declined') });
  });
  it('max_tokens: parses partial text, or returns fallback summary when empty', async () => {
    beta.mockResolvedValueOnce(msg('{"name":"Tower","summary":"A tower."}', 'max_tokens'));
    expect(await (await worker.fetch(req({ image: JPEG, context: ctx }), env)).json()).toMatchObject({ name: 'Tower' });
    beta.mockResolvedValueOnce({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '...' }] });
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: null, summary: expect.stringContaining('ran out') });
  });
  it('maps RateLimitError to 429 with retry-after', async () => {
    beta.mockRejectedValue(new Anthropic.RateLimitError(429, { error: { message: 'slow' } }, 'slow', new Headers({ 'retry-after': '42' })));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(429);
    expect(r.headers.get('Retry-After')).toBe('42');
  });
  it('maps auth / permission errors to 502 "upstream auth error"', async () => {
    for (const E of [Anthropic.AuthenticationError, Anthropic.PermissionDeniedError]) {
      beta.mockRejectedValueOnce(new E(401, { error: { message: 'bad key sk-secret' } }, 'bad key sk-secret', new Headers()));
      const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
      expect(r.status).toBe(502);
      expect(((await r.json()) as { error: string }).error).toBe('upstream auth error');
    }
  });
  it('maps timeout / connection / generic API errors to 502', async () => {
    const call = async (e: unknown) => {
      beta.mockRejectedValueOnce(e);
      const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
      return [r.status, ((await r.json()) as { error: string }).error] as const;
    };
    expect(await call(new Anthropic.APIConnectionTimeoutError())).toEqual([502, 'upstream timeout']);
    expect(await call(new Anthropic.APIConnectionError({ message: 'x' }))).toEqual([502, 'upstream unreachable']);
    expect(await call(new Anthropic.InternalServerError(500, { error: { message: 'boom' } }, 'boom', new Headers()))).toEqual([502, 'upstream error 500']);
    expect(await call(new Error('weird'))).toEqual([502, 'upstream error']);
  });
  it('per-IP rate limit', async () => {
    beta.mockImplementation(async () => msg(ok));
    const e = { ...env, IDENTIFY_RATE_PER_MIN: '2' };
    const s = [];
    for (let i = 0; i < 3; i++) s.push(await worker.fetch(req({ image: JPEG, context: ctx }, { ip: '9.9.9.9' }), e));
    expect(s.map((r) => r.status)).toEqual([200, 200, 429]);
    expect(Number(s[2].headers.get('Retry-After'))).toBeGreaterThan(0);
  });
  it('503 without API key; preflight ok', async () => {
    expect((await worker.fetch(req({ image: JPEG, context: ctx }), { ALLOWED_ORIGINS: ORIGIN })).status).toBe(503);
    const pre = await worker.fetch(new Request('https://w.dev/identify', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env);
    expect(pre.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  });
  it('aircraft GET route still works', async () => {
    fetchMock.mockResolvedValue(new Response('{"ac":[]}'));
    const r = await worker.fetch(new Request('https://w.dev/?lat=51&lon=0&nm=10'), {});
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('{"ac":[]}');
  });
});
