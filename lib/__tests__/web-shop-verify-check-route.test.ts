/** Route behaviour for POST /api/web-shop/verify/check (#1201 step 2, WS-I4/I7/I8). The rpc is a
 * stand-in; the SQL attempt counting is proven in web-checkout-636.pg.test.ts. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { webCodeHash } from '@/lib/shop/web-checkout-code';

const TOKEN = '22222222-2222-4222-8222-222222222222';
const PHONE = '+2348011111111';
const rpc = vi.fn();

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));

const { POST } = await import('@/app/api/web-shop/verify/check/route');

const call = (body: Record<string, unknown>) => POST(new NextRequest('http://x/api/web-shop/verify/check', { method: 'POST', body: JSON.stringify(body) }));
const phoneBody = (over: Record<string, unknown> = {}) => ({ tokenId: TOKEN, code: '123456', phone: PHONE, ...over });

beforeEach(() => { rpc.mockReset(); });

describe('POST /api/web-shop/verify/check', () => {
  it('right code: verified, and the rpc gets a hash bound to the phone, never the raw code', async () => {
    rpc.mockResolvedValueOnce({ data: { verified: true }, error: null });
    const res = await call(phoneBody());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ verified: true });
    const [name, args] = rpc.mock.calls[0];
    expect(name).toBe('svc_web_checkout_verify');
    expect(args).toEqual({ p_token_id: TOKEN, p_phone: PHONE, p_code_hash: webCodeHash('phone', PHONE, '123456') });
    expect(JSON.stringify(args)).not.toContain('123456');
  });

  it('wrong code with attempts left: WRONG_CODE and the count', async () => {
    rpc.mockResolvedValueOnce({ data: { verified: false, attempts_remaining: 3 }, error: null });
    const res = await call(phoneBody({ code: '000000' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ verified: false, code: 'WRONG_CODE', attemptsRemaining: 3 });
  });

  it('max attempts, expired and not found all get the same CODE_EXPIRED answer', async () => {
    const answers: unknown[] = [];
    for (const error of ['max_attempts', 'token_expired', 'token_not_found']) {
      rpc.mockResolvedValueOnce({ data: { error }, error: null });
      const res = await call(phoneBody());
      expect(res.status).toBe(400);
      answers.push(await res.json());
    }
    rpc.mockResolvedValueOnce({ data: null, error: null });
    const nullRes = await call(phoneBody());
    answers.push(await nullRes.json());
    for (const a of answers) expect(a).toEqual({ error: 'Code expired, request a new one', code: 'CODE_EXPIRED', attemptsRemaining: 0 });
  });

  it('already used: CODE_USED', async () => {
    rpc.mockResolvedValueOnce({ data: { error: 'token_already_used' }, error: null });
    const res = await call(phoneBody());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'CODE_USED' });
  });

  it('email code: hashed against the normalised email with the email rpc', async () => {
    rpc.mockResolvedValueOnce({ data: { verified: true }, error: null });
    const res = await call({ tokenId: TOKEN, code: '654321', kind: 'email', email: ' Ada@Example.TEST ' });
    expect(res.status).toBe(200);
    const [name, args] = rpc.mock.calls[0];
    expect(name).toBe('svc_web_checkout_verify_email');
    expect(args).toEqual({ p_token_id: TOKEN, p_code_hash: webCodeHash('email', 'ada@example.test', '654321') });
    expect(JSON.stringify(args)).not.toContain('654321');
  });

  it('rejects a bad token id, a non-6-digit code, a bad phone or email before the rpc', async () => {
    expect(await (await call(phoneBody({ tokenId: 'nope' }))).json()).toMatchObject({ code: 'INVALID_CODE' });
    expect(await (await call(phoneBody({ code: '12345' }))).json()).toMatchObject({ code: 'INVALID_CODE' });
    expect(await (await call(phoneBody({ code: 'abcdef' }))).json()).toMatchObject({ code: 'INVALID_CODE' });
    expect(await (await call(phoneBody({ phone: '12' }))).json()).toMatchObject({ code: 'INVALID_PHONE' });
    expect(await (await call({ tokenId: TOKEN, code: '123456', kind: 'email', email: 'x' })).json()).toMatchObject({ code: 'INVALID_EMAIL' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('an rpc error is a 500', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } });
    expect((await call(phoneBody())).status).toBe(500);
  });
});
