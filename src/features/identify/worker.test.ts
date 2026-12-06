import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../../proxy/worker.js';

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
const anthropic = (text: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(status === 200 ? { stop_reason: 'end_turn', content: [{ type: 'text', text }] } : { error: { message: 'boom' } }), { status, headers });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('POST /identify', () => {
  it('403 when ALLOWED_ORIGINS is unset', async () => {
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), { ANTHROPIC_API_KEY: 'k' });
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('configure ALLOWED_ORIGINS');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('403 for a foreign origin', async () => {
    expect((await worker.fetch(req({ image: JPEG, context: ctx }, { origin: 'https://evil.example' }), env)).status).toBe(403);
  });
  it('400 for bad image / context / json, 415 for content-type', async () => {
    const bad = async (b: unknown, t?: string) => (await worker.fetch(req(b, { type: t }), env)).status;
    expect(await bad({ image: btoa('not a jpeg'.repeat(10)), context: ctx })).toBe(400);
    expect(await bad({ image: 'data:image/jpeg;base64,' + JPEG, context: ctx })).toBe(400);
    expect(await bad({ image: JPEG, context: { ...ctx, user: { lat: 99, lon: 0 } } })).toBe(400);
    expect(await bad({ image: JPEG, context: { ...ctx, heading: 'x' } })).toBe(400);
    expect(await bad('{nope')).toBe(400);
    expect(await bad({ image: JPEG, context: ctx }, 'text/plain')).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('413 for oversize body', async () => {
    const big = JSON.stringify({ image: JPEG, context: ctx, pad: 'x'.repeat(1.6 * 1024 * 1024) });
    expect((await worker.fetch(req(big), env)).status).toBe(413);
  });
  it('200 happy path; sends image block, model and key', async () => {
    fetchMock.mockResolvedValue(anthropic(JSON.stringify({ name: 'Tower', kind: 'landmark', confidence: 0.9, summary: 'A tower.', facts: ['a', 'b', 'c'], usedContext: ['poi:Tower'] })));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(200);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(await r.json()).toEqual({ name: 'Tower', kind: 'landmark', confidence: 0.9, summary: 'A tower.', facts: ['a', 'b'], usedContext: ['poi:Tower'] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk-test');
    const sent = JSON.parse(init.body as string);
    expect(sent.model).toBe('claude-haiku-5-5');
    expect(sent.max_tokens).toBe(400);
    expect(sent.thinking).toEqual({ type: 'disabled' });
    expect(sent.temperature).toBeUndefined();
    expect(sent.messages[0].content[0]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG } });
    expect(sent.messages[0].content[1].text).toContain('"Tower"');
  });
  it('IDENTIFY_MODEL override', async () => {
    fetchMock.mockResolvedValue(anthropic('{"name":null,"summary":"?"}'));
    await worker.fetch(req({ image: JPEG, context: ctx }), { ...env, IDENTIFY_MODEL: 'claude-sonnet-5-5' });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).model).toBe('claude-sonnet-5-5');
  });
  it('parse-failure fallback', async () => {
    fetchMock.mockResolvedValue(anthropic('Looks like a church, not sure.'));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: null, summary: 'Looks like a church, not sure.' });
  });
  it('passes upstream 429 with Retry-After', async () => {
    fetchMock.mockResolvedValue(anthropic('', 429, { 'Retry-After': '42' }));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(429);
    expect(r.headers.get('Retry-After')).toBe('42');
  });
  it('maps upstream errors and timeouts to 502', async () => {
    fetchMock.mockResolvedValueOnce(anthropic('', 500));
    const r = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: string }).error).toContain('boom');
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('t'), { name: 'TimeoutError' }));
    const t = await worker.fetch(req({ image: JPEG, context: ctx }), env);
    expect(t.status).toBe(502);
    expect(((await t.json()) as { error: string }).error).toBe('upstream timeout');
  });
  it('per-IP rate limit', async () => {
    fetchMock.mockImplementation(async () => anthropic('{"name":null,"summary":"?"}'));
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
