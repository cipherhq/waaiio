/**
 * #1665 r7 S5 — the capture read-back route (POST /api/internal/bot-captures). The real route,
 * staging check, token check (hasBearerSecret) and phone normaliser run; only the service client's
 * `.rpc` (M720 read_bot_captures) and the logger are stubbed.
 *
 *  - 404 unless this server's Supabase ref is staging; the flag variable alone never opens it, and
 *    the 404 is decided before any token check (a production probe learns nothing about tokens).
 *  - Refuses to serve (503) when either read token is unset/blank or both are equal.
 *  - 401 without a matching token; each token reads only its own robot's sub-range (403 otherwise).
 *  - The phone is normalised once (`+`, spaces, dashes, brackets, leading 00) and looked up by exact
 *    value; a trailing extra digit, a pattern or a list is refused, never matched.
 *  - One number per request, optional `since` and `after_id`; the rows are returned as stored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  logs: [] as string[],
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc: h.rpc }) }));
vi.mock('@/lib/logger', () => {
  const at = (msg: unknown) => { h.logs.push(String(msg)); };
  const logger: Record<string, unknown> = { error: at, warn: at, info: at, debug: at };
  logger.withContext = () => logger;
  return { logger };
});

import { POST } from '@/app/api/internal/bot-captures/route';
import { CAPTURE_FLAG } from '@/lib/bot-capture/capture-switch';
import { PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF } from '@/lib/supabase/project-refs';

const TESTER = 'convo-tester-read-token-0123456789';
const LIVE = 'live-robot-read-token-9876543210';
const STAGING_URL = `https://${STAGING_SUPABASE_REF}.supabase.co`;
const PRODUCTION_URL = `https://${PRODUCTION_SUPABASE_REF}.supabase.co`;
const ENV = ['NEXT_PUBLIC_SUPABASE_URL', 'BOT_CAPTURE_READ_TOKEN_CONVO_TESTER', 'BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT', CAPTURE_FLAG] as const;
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));

const ROW = { id: 7, captured_at: '2026-12-31T10:00:00+00:00', run_id: 'gh-1-1', business_id: null, message_type: 'text', text: 'Welcome', header: null, footer: null, buttons: null, rows: null, media_url: null };

function setEnv(over: Partial<Record<(typeof ENV)[number], string | undefined>>) {
  const values = { NEXT_PUBLIC_SUPABASE_URL: STAGING_URL, BOT_CAPTURE_READ_TOKEN_CONVO_TESTER: TESTER, BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT: LIVE, [CAPTURE_FLAG]: undefined, ...over };
  for (const k of ENV) { const v = values[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

function read(body: unknown, token: string | null = TESTER) {
  return POST(new NextRequest('https://staging.waaiio.com/api/internal/bot-captures', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

beforeEach(() => {
  h.rpc.mockReset();
  h.rpc.mockResolvedValue({ data: [ROW], error: null });
  h.logs = [];
  setEnv({});
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('S5 staging only, decided before the token (404)', () => {
  it.each([
    ['production ref', PRODUCTION_URL],
    ['an unknown ref', 'https://abcdefghijklmnopqrst.supabase.co'],
    ['no Supabase URL', undefined],
  ])('%s → 404 even with the capture flag on and a valid token, and nothing is read', async (_label, url) => {
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: url, [CAPTURE_FLAG]: 'on' });
    const res = await read({ phone: '+12025550101' });
    expect(res.status).toBe(404);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('on production a missing, wrong or valid token all get the same 404 body', async () => {
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_URL });
    const bodies = await Promise.all([null, 'wrong', TESTER].map(async t => {
      const res = await read({ phone: '+12025550101' }, t);
      return [res.status, await res.text()];
    }));
    expect(new Set(bodies.map(b => JSON.stringify(b))).size).toBe(1);
    expect(bodies[0][0]).toBe(404);
  });

  it('on production, unset or equal tokens still give 404, not the 503 that would reveal the configuration', async () => {
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_URL, BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT: TESTER });
    expect((await read({ phone: '+12025550101' })).status).toBe(404);
  });
});

describe('S5 token configuration (503) and token check (401)', () => {
  it.each([
    ['the convo-tester token is unset', { BOT_CAPTURE_READ_TOKEN_CONVO_TESTER: undefined }],
    ['the live-robot token is unset', { BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT: undefined }],
    ['a token is blank', { BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT: '   ' }],
    ['the two tokens are equal', { BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT: TESTER }],
  ])('refuses to serve at all when %s, even for a matching token', async (_label, over) => {
    setEnv(over);
    const res = await read({ phone: '+12025550101' }, TESTER);
    expect(res.status).toBe(503);
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.logs.some(l => l.includes('two read tokens'))).toBe(true);
  });

  it.each([
    ['no token', null],
    ['a wrong token of the same length', TESTER.replace(/.$/, 'x')],
    ['a token prefix', TESTER.slice(0, -1)],
  ])('%s → 401, nothing read', async (_label, token) => {
    const res = await read({ phone: '+12025550101' }, token);
    expect(res.status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('S5 each token reads only its own robot\u2019s sub-range', () => {
  it.each<[string, string, string, number]>([
    ['convo-tester', TESTER, '+12025550100', 200],
    ['convo-tester', TESTER, '+12025550189', 200],
    ['convo-tester', TESTER, '+12025550190', 403],
    ['convo-tester', TESTER, '+12025550199', 403],
    ['live-robot', LIVE, '+12025550190', 200],
    ['live-robot', LIVE, '+12025550199', 200],
    ['live-robot', LIVE, '+12025550189', 403],
    ['live-robot', LIVE, '+12025550100', 403],
  ])('%s token, %s → %i', async (_robot, token, phone, status) => {
    const res = await read({ phone }, token);
    expect(res.status).toBe(status);
    expect(h.rpc).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it('numbers outside the reserved range, including a real number, are refused', async () => {
    for (const phone of ['+12025550099', '+12025550200', '+2348012345678', '+447700900123']) {
      expect((await read({ phone })).status).toBe(403);
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('S5 one normalised number, exact match', () => {
  it.each(['+12025550101', '+1 202 555 0101', '+1-202-555-0101', '1 (202) 555-0101', '0012025550101', ' +12025550101 '])(
    '%s is looked up as exactly +12025550101', async (phone) => {
      const res = await read({ phone });
      expect(res.status).toBe(200);
      expect(h.rpc).toHaveBeenCalledWith('read_bot_captures', { p_recipient: '+12025550101', p_after_id: 0, p_since: null });
    });

  it.each([
    ['a trailing extra digit', '+120255501011', 403],
    ['a missing digit', '+1202555010', 403],
    ['a LIKE wildcard', '+1202555010%', 400],
    ['an underscore wildcard', '+1202555010_', 400],
    ['letters', '+1202555ABCD', 400],
    ['an empty string', '', 400],
  ])('%s is refused and never looked up', async (_label, phone, status) => {
    expect((await read({ phone })).status).toBe(status);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['a list of numbers', { phone: ['+12025550101', '+12025550102'] }],
    ['a second number field', { phone: '+12025550101', phones: ['+12025550102'] }],
    ['no phone', {}],
    ['a JSON array body', ['+12025550101']],
    ['an invalid since', { phone: '+12025550101', since: 'yesterday' }],
    ['a negative after_id', { phone: '+12025550101', after_id: -1 }],
    ['a fractional after_id', { phone: '+12025550101', after_id: 1.5 }],
    ['not JSON', 'phone=+12025550101'],
    ['a body over 1 KB', { phone: '+12025550101', pad: 'x'.repeat(1100) }],
  ])('%s → 400, nothing read', async (_label, body) => {
    expect((await read(body)).status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('S5 read result', () => {
  it('passes since (as ISO) and after_id, and returns the stored rows unchanged with no-store', async () => {
    const res = await read({ phone: '+12025550101', since: '2026-12-31T09:59:00Z', after_id: 6 });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ captures: [ROW] });
    expect(h.rpc).toHaveBeenCalledWith('read_bot_captures', { p_recipient: '+12025550101', p_after_id: 6, p_since: '2026-12-31T09:59:00.000Z' });
  });

  it('no rows → an empty list', async () => {
    h.rpc.mockResolvedValue({ data: null, error: null });
    expect(await (await read({ phone: '+12025550101' })).json()).toEqual({ captures: [] });
  });

  it('a store error → 503 with no detail', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '42883', message: 'function does not exist' } });
    const res = await read({ phone: '+12025550101' });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('42883');
  });
});
