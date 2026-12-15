/**
 * Waaiio Delivery PR-6 (M624): the app side of rider payouts. The SQL is proven against PostgreSQL in
 * waaiio-delivery-624.pg.test.ts; here only what the app decides is tested, with the database and Paystack stubbed.
 *
 *   webhook   the production POST /api/webhooks/paystack-transfer handler: an event signed with the rider-payout key
 *             goes to svc_wdp_apply_result and never to the merchant path; a rdrpay_ reference signed with the main key
 *             is ignored (200); a merchant event is unchanged; a database failure on a rider event answers 500
 *   paystack  how Paystack's answers are read: only a definite refusal is 'rejected'; anything unclear is 'unknown'
 *   worker    fails closed without PAYSTACK_RIDER_PAYOUT_SECRET_KEY or with the switch off: nothing is read or sent
 *   copy      the approved W-D67 / W-D67a / W-D68 texts and the MY PAY statement
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createHmac } from 'crypto';

const m = vi.hoisted(() => ({
  rpc: vi.fn(), from: vi.fn(), sendPlatformText: vi.fn(async () => true),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc: m.rpc, from: m.from }) }));
vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformText: m.sendPlatformText }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { POST } from '@/app/api/webhooks/paystack-transfer/route';
import { classifyInitiate, classifyVerify, riderPayoutKey } from '@/lib/waaiio-delivery/payouts/paystack';
import { runRiderPayouts } from '@/lib/waaiio-delivery/payouts/worker';
import { PAYOUT_COPY, RIDER_MY_PAY, statementText } from '@/lib/waaiio-delivery/payouts/copy';

// Fake keys built at runtime (shaped like Paystack test keys so riderPayoutKey accepts them).
const fakeKey = (name: string) => ['sk', 'test', name].join('_');
const MAIN = fakeKey('main_account_key');
const RIDER = fakeKey('rider_payout_account_key');
const PAYOUT = '11111111-1111-4111-8111-111111111111';
const REF = `rdrpay_${PAYOUT}_1`;
const sign = (key: string, body: string) => createHmac('sha512', key).update(body).digest('hex');
function post(body: object, key: string) {
  const raw = JSON.stringify(body);
  return new NextRequest('https://waaiio.com/api/webhooks/paystack-transfer', {
    method: 'POST', body: raw, headers: { 'x-paystack-signature': sign(key, raw), 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  m.rpc.mockReset(); m.from.mockReset(); m.sendPlatformText.mockClear();
  vi.stubEnv('PAYSTACK_SECRET_KEY', MAIN);
  vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', RIDER);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('webhook routing (T-W22)', () => {
  it('a transfer.success signed with the rider-payout key is applied once by reference, then the rider is told', async () => {
    m.rpc.mockImplementation(async (name: string) => {
      if (name === 'svc_wdp_apply_result') return { data: { ok: true, outcome: 'applied', payout_id: PAYOUT }, error: null };
      if (name === 'svc_wdp_claim_notice') {
        return { data: { phone: '2348011112222', amount_minor: 116000, order_ref: 'AB12', bank_name: 'GTBank', account_last4: '1234', reference: REF }, error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    });
    const res = await POST(post({ event: 'transfer.success', data: { reference: REF, transfer_code: 'TRF_abc123', amount: 116000 } }, RIDER));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: 'applied' });
    expect(m.rpc.mock.calls[0]).toEqual(['svc_wdp_apply_result', {
      p_reference: REF, p_transfer_code: 'TRF_abc123', p_event: 'success', p_amount_minor: 116000,
      p_provider_event_id: `webhook:transfer.success:${REF}`, p_source: 'webhook', p_reason: null }]);
    expect(m.rpc.mock.calls.map(c => c[0])).not.toContain('claim_webhook_event');
    expect(m.sendPlatformText).toHaveBeenCalledWith('2348011112222', PAYOUT_COPY.sent({ amountMinor: 116000, orderRef: 'AB12',
      bank: 'GTBank', last4: '1234', reference: REF }), 'waaiio-delivery-payout-paid');
  });

  it('a rider event the database cannot save answers 500 (Paystack retries; the event id makes it safe)', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'connection lost' } });
    const res = await POST(post({ event: 'transfer.failed', data: { reference: REF, amount: 116000 } }, RIDER));
    expect(res.status).toBe(500);
  });

  it('a rider-account event that is not a rider payout is acknowledged and ignored', async () => {
    const res = await POST(post({ event: 'transfer.success', data: { reference: 'PO-merchant-1', transfer_code: 'TRF_x1y2z3' } }, RIDER));
    expect(res.status).toBe(200);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('a rdrpay_ reference signed with the main key never reaches either payout table', async () => {
    const res = await POST(post({ event: 'transfer.success', data: { reference: REF, transfer_code: 'TRF_abc123' } }, MAIN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, ignored: 'rider_reference' });
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('a merchant transfer event still takes the merchant path, with or without the rider key', async () => {
    for (const riderKey of [RIDER, '']) {
      m.rpc.mockReset();
      vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', riderKey);
      m.rpc.mockResolvedValue({ data: { claimed: false, reason: 'already_completed' }, error: null });
      const res = await POST(post({ event: 'transfer.success', data: { reference: 'PO-1', transfer_code: 'TRF_merchant1' } }, MAIN));
      expect(m.rpc.mock.calls[0][0]).toBe('claim_webhook_event');
      expect(m.rpc.mock.calls.map(c => c[0])).not.toContain('svc_wdp_apply_result');
      expect(res.status).toBe(200);
    }
  });

  it('without the rider key, a body signed by the rider account is refused as a bad signature', async () => {
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', '');
    const res = await POST(post({ event: 'transfer.success', data: { reference: REF, transfer_code: 'TRF_abc123' } }, RIDER));
    expect(res.status).toBe(401);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});

describe('Paystack answers', () => {
  it('only a definite refusal is rejected; a timeout, a server error or a known reference is unknown', () => {
    expect(classifyInitiate({ status: 200, body: { status: true, data: { status: 'pending', transfer_code: 'TRF_abcd1234' } } }))
      .toEqual({ outcome: 'accepted', transferCode: 'TRF_abcd1234' });
    expect(classifyInitiate({ status: 200, body: { status: true, data: { status: 'otp', transfer_code: 'TRF_abcd1234' } } }))
      .toMatchObject({ outcome: 'otp' });
    expect(classifyInitiate({ status: 400, body: { status: false, message: 'Invalid recipient' } }))
      .toEqual({ outcome: 'rejected', reason: 'Invalid recipient' });
    expect(classifyInitiate({ status: 400, body: { status: false, message: 'Duplicate Transfer Reference' } })).toMatchObject({ outcome: 'unknown' });
    expect(classifyInitiate({ status: 500, body: null })).toMatchObject({ outcome: 'unknown' });
    expect(classifyInitiate({ status: 0, body: null })).toMatchObject({ outcome: 'unknown' });
    expect(classifyInitiate(null)).toMatchObject({ outcome: 'unknown' });
  });

  it('verify gives a final result only', () => {
    expect(classifyVerify({ status: 200, body: { status: true, data: { status: 'success', amount: 116000, transfer_code: 'TRF_abcd1234' } } }))
      .toEqual({ event: 'success', transferCode: 'TRF_abcd1234', amountMinor: 116000, reason: null });
    expect(classifyVerify({ status: 200, body: { status: true, data: { status: 'pending' } } })).toBeNull();
    expect(classifyVerify({ status: 404, body: { status: false } })).toBeNull();
  });

  it('the rider-payout key must look like a Paystack secret key', () => {
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', ['pk', 'test', 'public'].join('_'));
    expect(riderPayoutKey()).toBeNull();
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', RIDER);
    expect(riderPayoutKey()).toBe(RIDER);
  });

  it('the rider-payout key is refused when it is the main key, when the main key is missing, or when its mode differs from the main key', () => {
    // The same key would make merchant transfer events look like rider events.
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', MAIN);
    expect(riderPayoutKey()).toBeNull();
    const live = (name: string) => ['sk', 'live', name].join('_');
    vi.stubEnv('PAYSTACK_SECRET_KEY', live('main_account_key'));
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', RIDER);
    expect(riderPayoutKey()).toBeNull();
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', live('rider_payout_account_key'));
    expect(riderPayoutKey()).toBe(live('rider_payout_account_key'));
    // A live rider key with a test main key, or with no main key: refused (the modes must match).
    vi.stubEnv('PAYSTACK_SECRET_KEY', MAIN);
    expect(riderPayoutKey()).toBeNull();
    vi.stubEnv('PAYSTACK_SECRET_KEY', '');
    expect(riderPayoutKey()).toBeNull();
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', RIDER);
    expect(riderPayoutKey()).toBeNull();
  });
});

describe('worker fails closed', () => {
  it('without the rider-payout key nothing is read, checked or sent', async () => {
    vi.stubEnv('PAYSTACK_RIDER_PAYOUT_SECRET_KEY', '');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const db = { rpc: vi.fn(), from: vi.fn() };
    expect(await runRiderPayouts(db as any)).toMatchObject({ skipped: 'not_configured', sent: 0 });
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('with the main switch off nothing is sent', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: false }, error: null }) };
    const db = { rpc: vi.fn(), from: vi.fn(() => q) };
    expect(await runRiderPayouts(db as any)).toMatchObject({ skipped: 'off', sent: 0 });
    expect(db.from).toHaveBeenCalledWith('delivery_operational_settings');
    expect(db.rpc).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('with no balance reading the payout is evaluated with a null balance and no transfer is made', async () => {
    const fetch = vi.fn(async () => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: true }, error: null }) };
    const rpc = vi.fn(async (name: string, args: any) => {
      if (name === 'svc_wdp_stale') return { data: [], error: null };
      if (name === 'svc_wdp_due') return { data: [PAYOUT], error: null };
      if (name === 'svc_wdp_evaluate') { expect(args.p_balance_minor).toBeNull(); return { data: { ok: false, reason: 'balance_unknown' }, error: null }; }
      throw new Error(`unexpected rpc ${name}`);
    });
    const r = await runRiderPayouts({ rpc, from: vi.fn(() => q) } as any);
    expect(r).toMatchObject({ evaluated: 1, sent: 0 });
    expect(fetch.mock.calls.map(c => String((c as unknown[])[0]))).toEqual(['https://api.paystack.co/balance']);
  });
});

describe('rider messages', () => {
  it('the approved W-D67, W-D67a and W-D68 texts', () => {
    expect(PAYOUT_COPY.sent({ amountMinor: 116000, orderRef: 'AB12', bank: 'GTBank', last4: '1234', reference: REF }))
      .toBe(`₦1,160 for order AB12 sent to GTBank ••••1234. Ref ${REF}.`);
    expect(PAYOUT_COPY.waiting({ amountMinor: 116000, orderRef: 'AB12' }))
      .toBe("Your ₦1,160 for order AB12 is being checked. We'll send it soon, and by 9am at the latest.");
    expect(PAYOUT_COPY.failed({ amountMinor: 116000 }))
      .toBe("Your payout of ₦1,160 didn't go through. We'll try again; check your bank details with 'MY PAY'.");
  });

  it('MY PAY: today and earlier this week, each status, the bank in force (last 4 only)', () => {
    expect(RIDER_MY_PAY.test(' my pay ')).toBe(true);
    expect(RIDER_MY_PAY.test('my payment')).toBe(false);
    const text = statementText([
      { amount_minor: 116000, kind: 'job', status: 'paid', wait_reason: null, order_ref: 'AB12', earned_at: '', today: true, reference: REF },
      { amount_minor: 50000, kind: 'cancel_trip', status: 'waiting_check', wait_reason: 'first_jobs', order_ref: 'CD34', earned_at: '', today: false, reference: null },
    ], { bank_name: 'GTBank', last4: '1234', status: 'active', hold_until: null });
    expect(text).toBe([
      'Your pay', 'Paid to: GTBank ••••1234. Reply BANK to change it.', 'Today:',
      `• ₦1,160 order AB12: sent. Ref ${REF}`, 'Earlier this week:', '• ₦500 order CD34 (cancelled trip): being checked (first jobs).',
    ].join('\n'));
    // Held at the daily cap: a staff member releases it, so no time is promised.
    expect(statementText([{ amount_minor: 116000, kind: 'job', status: 'waiting_cap', wait_reason: 'platform_daily_cap', order_ref: 'EF56',
      earned_at: '', today: true, reference: null }], { bank_name: 'GTBank', last4: '1234', status: 'active', hold_until: null }))
      .toContain('• ₦1,160 order EF56: being checked');
    expect(statementText([], null)).toBe('Your pay\nNo pay yet this week.\nWe have no bank account for you yet. Reply BANK to add one.');
  });
});
