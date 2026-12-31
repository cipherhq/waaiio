/**
 * The short link a booking or stay balance request now sends (Owner 2026-12-30), tapped through the
 * real /api/pay route and the real Supabase client over an in-memory REST stand-in: an open balance
 * payment opens its own provider page on every custody route, and a paid, closed or timed-out one
 * does not. The route that sends the link is booking-request-balance-route.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/pay/route';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { postgrestStandIn, readRows, SUPABASE_URL, type Row } from './helpers/pay-link-postgrest';

const P = 'a1111111-1111-4111-8111-111111111111';
const T = 'b3333333-3333-4333-8333-333333333333';
const BIZ = 'c5555555-5555-4555-8555-555555555555';
const UNAVAILABLE = 'https://www.waaiio.com/payment-success?error=link-expired';

let tables: Record<string, Row[]>;
let rest: ReturnType<typeof postgrestStandIn>;
let visitor = 0;

type Kind = 'booking' | 'stay';
const tableOf = { booking: 'bookings', stay: 'reservations' } as const;
const columnOf = { booking: 'booking_id', stay: 'reservation_id' } as const;

/** Where the money goes, as initializePayment records it on the balance payment. */
const ROUTES: [string, string, Row][] = [
  ['Waaiio Paystack', 'paystack', { checkout_url: 'https://checkout.paystack.com/acc_waaiio', payment_origin: 'platform' }],
  ['Paystack split', 'paystack', { checkout_url: 'https://checkout.paystack.com/acc_split', payment_origin: 'platform', provider_account_id: 'ACCT_1', provider_split: 'paystack_subaccount' }],
  ['Waaiio Stripe', 'stripe', { checkout_url: 'https://checkout.stripe.com/c/pay/cs_waaiio', payment_origin: 'platform', stripe_session_id: 'cs_waaiio' }],
  ['Stripe Connect split', 'stripe', { checkout_url: 'https://checkout.stripe.com/c/pay/cs_connect', payment_origin: 'connect', connect: true, connect_account_id: 'acct_1', stripe_session_id: 'cs_connect' }],
];

function given(kind: Kind, gateway: string, meta: Row, p: Row = {}, t: Row = {}) {
  tables[tableOf[kind]] = [{
    id: T, business_id: BIZ, status: 'confirmed', deleted_at: null, total_amount: 20000, flow_type: 'scheduling', ...t,
  }];
  tables.payments = [{
    id: P, business_id: BIZ, status: 'pending', gateway, gateway_status: 'pending', gateway_reference: 'WA-BK-1000-BAL',
    finalization_completed_at: null, deleted_at: null, booking_id: null, order_id: null, invoice_id: null,
    reservation_id: null, campaign_id: null, amount: 15000, refund_amount: 0,
    metadata: { ...meta, balance_request: true }, [columnOf[kind]]: T, ...p,
  }];
}

async function tap() {
  const res = await GET(new NextRequest(`https://www.waaiio.com/api/pay?ref=${encodePaymentId(P)}`, {
    headers: { 'x-forwarded-for': `balance-visitor-${visitor++}` },
  }));
  const html = res.status === 200 ? await res.text() : '';
  return {
    status: res.status, location: res.headers.get('location') ?? '',
    heading: /<h1>(.*?)<\/h1>/.exec(html)?.[1].replace(/&#039;/g, "'"),
  };
}

beforeEach(() => {
  tables = {
    platform_settings: [{ key: 'pay_link_states', value: true }],
    businesses: [{ id: BIZ, name: 'Ada Styles', is_whitelabel: false }],
    payments: [],
  };
  rest = postgrestStandIn(read => readRows(tables, read));
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.stubEnv('STRIPE_SECRET_KEY', 'stripe-test-value');
  vi.stubGlobal('fetch', vi.fn(rest.fetchStub));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  // Reads only, and nothing but the database is called (no provider API).
  expect(new Set(rest.log.methods)).toSatisfy((m: Set<string>) => [...m].every(x => x === 'GET'));
  expect(rest.log.otherHosts).toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(ROUTES)('balance link, custody route: %s', (_name, gateway, meta) => {
  it.each(['booking', 'stay'] as Kind[])('an open %s balance opens its own provider page, with the switch on or off', async kind => {
    given(kind, gateway, meta);
    const opens = { status: 302, location: meta.checkout_url, heading: undefined };
    expect(await tap()).toEqual(opens);
    tables.platform_settings = [];
    expect(await tap()).toEqual(opens);
  });

  it.each(['booking', 'stay'] as Kind[])('a paid %s balance link says it has been paid and does not open', async kind => {
    given(kind, gateway, meta, { status: 'success', gateway_status: 'success', finalization_completed_at: '2026-12-30T10:00:00Z' });
    const paid = await tap();
    expect(paid.heading).toBe('This link has been paid');
    expect(paid.location).not.toBe(meta.checkout_url);
  });

  it.each(['booking', 'stay'] as Kind[])('a %s balance link on a cancelled %s does not open', async kind => {
    given(kind, gateway, meta, {}, { status: 'cancelled' });
    expect((await tap()).heading).toBe(`This ${kind} is closed`);
  });

  it('a balance payment that failed or expired does not open', async () => {
    given('booking', gateway, meta, { status: 'failed', gateway_status: 'expired' });
    const res = await tap();
    expect(res.location).not.toBe(meta.checkout_url);
    tables.platform_settings = [];
    expect(await tap()).toEqual({ status: 302, location: UNAVAILABLE, heading: undefined });
  });

  it('with the state switch off, a paid balance link goes to the general "link expired" page', async () => {
    tables.platform_settings = [];
    given('booking', gateway, meta, { status: 'success', gateway_status: 'success', finalization_completed_at: 'x' });
    expect(await tap()).toEqual({ status: 302, location: UNAVAILABLE, heading: undefined });
  });
});
