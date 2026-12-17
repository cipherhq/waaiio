/** Route behaviour for POST /api/web-shop/verify/send (#1201 step 2, WS-I1–I7). Supabase, the
 * WhatsApp send path and the email sender are stood in for; the SQL limits themselves are
 * proven in web-checkout-636.pg.test.ts. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { webCodeHash } from '@/lib/shop/web-checkout-code';

const BIZ = '11111111-1111-4111-8111-111111111111';
const TOKEN = '22222222-2222-4222-8222-222222222222';
const PHONE = '+2348011111111';

const H = vi.hoisted(() => ({
  codes: [] as string[],
  rpc: vi.fn(),
  gate: vi.fn(),
  blocked: vi.fn(),
  orchestrate: vi.fn(),
  directRoute: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc: H.rpc, from: () => { throw new Error('no table read expected'); } }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/shop/web-checkout-gate', () => ({ loadWebCheckoutBusiness: (...a: unknown[]) => H.gate(...a) }));
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: (...a: unknown[]) => H.blocked(...a) }));
vi.mock('@/lib/channels/otp-send-orchestrator', () => ({ orchestrateOtpSend: (...a: unknown[]) => H.orchestrate(...a) }));
vi.mock('@/lib/channels/direct-route-attempt', () => ({ withDirectRouteAttempt: (...a: unknown[]) => H.directRoute(...a) }));
vi.mock('@/lib/channels/staging-whatsapp-routing', () => ({ isStagingWhatsAppRouting: () => false, loadStagingDesignatedChannel: async () => null }));
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class {} }));
vi.mock('@/lib/email/client', () => ({ sendEmail: (...a: unknown[]) => H.sendEmail(...a) }));
vi.mock('@/lib/email/layout', () => ({ wrap: (html: string) => html }));
// Real hashing and normalising; only the random code is fixed so the test can check it never leaves raw.
vi.mock('@/lib/shop/web-checkout-code', async (orig) => {
  const real = await orig<typeof import('@/lib/shop/web-checkout-code')>();
  return { ...real, newWebCode: () => H.codes.shift() ?? '000000' };
});

const { POST } = await import('@/app/api/web-shop/verify/send/route');

const call = (body: Record<string, unknown>) => POST(new NextRequest('http://x/api/web-shop/verify/send', { method: 'POST', body: JSON.stringify(body) }));
const body = (over: Record<string, unknown> = {}) => ({ businessId: BIZ, phone: PHONE, firstName: 'Ada', lastName: 'Obi', ...over });

beforeEach(() => {
  H.codes = ['123456', '654321'];
  for (const f of [H.rpc, H.gate, H.blocked, H.orchestrate, H.directRoute, H.sendEmail]) f.mockReset();
  H.gate.mockResolvedValue({ id: BIZ, name: 'Mama Put', country_code: 'NG', bot_code: 'MAMA', timezone: null, gateway: 'paystack', currency: 'NGN' });
  H.blocked.mockResolvedValue(false);
  H.rpc.mockResolvedValue({ data: { token_id: TOKEN }, error: null });
  H.orchestrate.mockResolvedValue({ sent: true });
  H.sendEmail.mockResolvedValue(undefined);
});

describe('POST /api/web-shop/verify/send', () => {
  it('refuses missing names, a bad phone, a bad email and a bad shop id before any work', async () => {
    const cases: Array<[Record<string, unknown>, number, string | undefined]> = [
      [body({ firstName: ' ' }), 400, 'NAME_REQUIRED'],
      [body({ lastName: '' }), 400, 'NAME_REQUIRED'],
      [body({ phone: '12' }), 400, 'INVALID_PHONE'],
      [body({ phone: undefined }), 400, 'INVALID_PHONE'],
      [body({ email: 'not-an-email' }), 400, 'INVALID_EMAIL'],
      [body({ businessId: 'abc' }), 404, undefined],
    ];
    for (const [b, status, code] of cases) {
      const res = await call(b);
      expect(res.status).toBe(status);
      const json = await res.json();
      if (code) expect(json.code).toBe(code);
      else expect(json.error).toBe('Shop not found');
    }
    expect(H.gate).not.toHaveBeenCalled();
    expect(H.rpc).not.toHaveBeenCalled();
    expect(H.orchestrate).not.toHaveBeenCalled();
  });

  it('a shop that cannot take web orders gets NOT_AVAILABLE and no code', async () => {
    H.gate.mockResolvedValueOnce(null);
    const res = await call(body());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'NOT_AVAILABLE' });
    expect(H.rpc).not.toHaveBeenCalled();
    expect(H.orchestrate).not.toHaveBeenCalled();
  });

  it('stores only hashes of the codes, sends the WhatsApp code, and answers with the token', async () => {
    const res = await call(body());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tokenId: TOKEN, expiresIn: 300, emailCodeSent: false });

    expect(H.rpc).toHaveBeenCalledTimes(1);
    const [name, args] = H.rpc.mock.calls[0];
    expect(name).toBe('svc_web_checkout_issue_token');
    expect(args).toMatchObject({ p_business_id: BIZ, p_phone: PHONE, p_name_first: 'Ada', p_name_last: 'Obi', p_email: null, p_email_code_hash: null });
    expect(args.p_code_hash).toBe(webCodeHash('phone', PHONE, '123456'));
    expect(JSON.stringify(args)).not.toContain('123456');

    expect(H.orchestrate).toHaveBeenCalledTimes(1);
    expect(H.orchestrate.mock.calls[0][0]).toMatchObject({ phone: PHONE, code: '123456', templateName: 'waaiio_login_otp' });
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('too many codes: 429 TOO_MANY_CODES and no message sent', async () => {
    H.rpc.mockResolvedValueOnce({ data: { error: 'too_many' }, error: null });
    const res = await call(body({ email: 'ada@example.test' }));
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: 'TOO_MANY_CODES' });
    expect(H.orchestrate).not.toHaveBeenCalled();
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('a database error is a 500 and no message is sent', async () => {
    H.rpc.mockResolvedValueOnce({ data: null, error: { code: '57014', message: 'boom' } });
    const res = await call(body());
    expect(res.status).toBe(500);
    expect(H.orchestrate).not.toHaveBeenCalled();

    H.rpc.mockResolvedValueOnce({ data: {}, error: null });
    expect((await call(body())).status).toBe(500);
    expect(H.orchestrate).not.toHaveBeenCalled();
  });

  it('a blocked customer gets the same 200 body but no WhatsApp and no email', async () => {
    H.blocked.mockResolvedValue(true);
    const res = await call(body({ email: 'ada@example.test' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tokenId: TOKEN, expiresIn: 300, emailCodeSent: true });
    expect(H.blocked.mock.calls[0][1]).toMatchObject({ businessId: BIZ, phone: PHONE, email: 'ada@example.test', countryCode: 'NG' });
    expect(H.orchestrate).not.toHaveBeenCalled();
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('WhatsApp send failure: 503 SEND_FAILED and no email', async () => {
    H.orchestrate.mockResolvedValueOnce({ sent: false });
    const res = await call(body({ email: 'ada@example.test' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'SEND_FAILED' });
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('with an email: both codes are sent, each hashed against its own target', async () => {
    const res = await call(body({ email: ' Ada@Example.TEST ' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ emailCodeSent: true });

    const args = H.rpc.mock.calls[0][1];
    expect(args.p_email).toBe('ada@example.test');
    expect(args.p_code_hash).toBe(webCodeHash('phone', PHONE, '123456'));
    expect(args.p_email_code_hash).toBe(webCodeHash('email', 'ada@example.test', '654321'));
    expect(JSON.stringify(args)).not.toMatch(/123456|654321/);

    expect(H.orchestrate.mock.calls[0][0]).toMatchObject({ code: '123456' });
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    expect(H.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'ada@example.test', subject: '654321 is your Waaiio verification code' });
  });

  it('an email send failure does not fail the request (the WhatsApp code went out)', async () => {
    H.sendEmail.mockRejectedValueOnce(new Error('resend down'));
    const res = await call(body({ email: 'ada@example.test' }));
    expect(res.status).toBe(200);
    expect(H.orchestrate).toHaveBeenCalledTimes(1);
  });
});
