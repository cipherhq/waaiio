/**
 * Pay links resolve one payment by its exact id.
 *
 * The real route, the real link producers and the real Supabase client run against an
 * in-memory PostgREST stand-in behind `fetch`, so assertions see the actual requests sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/pay/route';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { paymentFlow } from '@/lib/bot/flows/payment.flow';

const m = vi.hoisted(() => ({ gateway: vi.fn(), recurringCheckout: vi.fn() }));

vi.mock('@/lib/payments/factory', () => {
  const gateway = { name: 'paystack', initializePayment: m.gateway };
  return { getPaymentGateway: () => gateway, getPaymentGatewayByName: () => gateway };
});
vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
  resolveCountryGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
  reconcileNullGateways: vi.fn().mockResolvedValue({ updated: 0, errors: [] }),
}));
vi.mock('@/lib/payments/stripe-recurring', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createRecurringCheckout: m.recurringCheckout,
}));
vi.mock('@/lib/constants', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrencyCode: () => 'USD', // read from the countries cache, not loaded here
}));

type Row = Record<string, unknown>;
const SUPABASE_URL = 'http://supabase.test';
const OWN_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';
// The 22-character codes of OWN_ID and OTHER_ID
const OWN_CODE = '0WCfTognyye34UJm92NqYz';
const OTHER_CODE = '12PKxdNbwRbrRramk9I9Ni';

let tables: Record<string, Row[]>;
let requests: URL[];
let failInsertInto: string | null;
let failReadOf: string | null;
let failUpdateOf: string | null;
let visitor = 0;

function matches(row: Row, column: string, filter: string): boolean {
  const [root, key] = column.split('->>');
  const value = key ? (row[root] as Row | undefined)?.[key] : row[root];
  const op = filter.slice(0, filter.indexOf('.'));
  const operand = filter.slice(op.length + 1);
  if (op === 'eq') return String(value) === operand;
  if (op === 'neq') return String(value) !== operand;
  if (op === 'is') return operand === 'null' ? value == null : String(value) === operand;
  if (op === 'in') return operand.slice(1, -1).split(',').includes(String(value));
  return false;
}

async function postgrest(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  // The pay_link_states setting is missing here: the gate works as without link states
  if (url.pathname !== '/rest/v1/platform_settings') requests.push(url);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.origin !== SUPABASE_URL) throw new Error(`unexpected request to ${url.origin}`);
  const name = url.pathname.replace('/rest/v1/', '');
  if (name === 'rpc/reserve_merchant_tax_payment_980') return json({ taxable: false });
  if (name.startsWith('rpc/')) return json(null);

  const headers = new Headers(init?.headers);
  const one = headers.get('Accept')?.includes('vnd.pgrst.object');
  const table = (tables[name] ??= []);
  let rows: Row[];
  if (init?.method === 'POST') {
    if (failInsertInto === name) return json({ message: 'detail text', code: 'XX000' }, 400);
    const row = { id: OWN_ID, created_at: new Date().toISOString(), ...JSON.parse(String(init.body)) };
    table.push(row);
    rows = [row];
  } else {
    if (failReadOf === name) return json({ message: 'detail text', code: 'XX000' }, 400);
    if (init?.method === 'PATCH' && failUpdateOf === name) return json({ message: 'detail text', code: 'XX000' }, 400);
    rows = table.filter(row => [...url.searchParams].every(([k, v]) =>
      ['select', 'order', 'limit', 'columns', 'offset'].includes(k) || matches(row, k, v)));
    if (init?.method === 'PATCH') rows.forEach(row => Object.assign(row, JSON.parse(String(init.body))));
    if (url.searchParams.get('order') === 'created_at.desc') {
      rows = [...rows].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    const limit = url.searchParams.get('limit');
    if (limit) rows = rows.slice(0, Number(limit));
  }
  if (!headers.get('Prefer')?.includes('return=representation') && init?.method && init.method !== 'GET') {
    return new Response(null, { status: 204 });
  }
  if (one) return rows.length === 1 ? json(rows[0]) : json({ code: 'PGRST116', message: 'not one row' }, 406);
  return json(rows);
}

const checkout = (name: string) => `https://checkout.paystack.com/${name}`;

function payment(overrides: Row = {}): Row {
  return {
    id: OWN_ID, gateway: 'paystack', gateway_reference: 'WA-PY-2828', status: 'pending', booking_id: null,
    amount: 5000, currency: 'NGN', created_at: '2026-12-01T11:00:00Z', metadata: { checkout_url: checkout('own') }, ...overrides,
  };
}

function otherPayment(): Row {
  return payment({ id: OTHER_ID, gateway_reference: 'WA-PY-1111', metadata: { checkout_url: checkout('other') } });
}

async function open(link: string): Promise<{ status: number; location: string }> {
  const url = link.startsWith('http') ? link : `https://www.waaiio.com/api/pay?ref=${link}`;
  const res = await GET(new NextRequest(url, { headers: { 'x-forwarded-for': `visitor-${visitor++}` } }));
  return { status: res.status, location: res.headers.get('location') ?? '' };
}

beforeEach(() => {
  tables = { payments: [] };
  requests = [];
  failInsertInto = failReadOf = failUpdateOf = null;
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  vi.stubGlobal('fetch', vi.fn(postgrest));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('payment id links', () => {
  it('opens exactly the payment with that id', async () => {
    tables.payments = [otherPayment(), payment()];
    expect(await open(OWN_ID)).toEqual({ status: 302, location: checkout('own') });
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get('id')).toBe(`eq.${OWN_ID}`);
    expect(requests[0].searchParams.get('status')).toBe('eq.pending');
  });

  it('does not open an unknown id', async () => {
    tables.payments = [payment()];
    const res = await open(UNKNOWN_ID);
    expect(res.status).toBe(302);
    expect(res.location).toBe('https://www.waaiio.com/payment-success?error=link-expired');
  });

  it.each(['success', 'failed', 'refunded'])('does not open a %s payment', async status => {
    tables.payments = [payment({ status })];
    expect((await open(OWN_ID)).location).toContain('error=link-expired');
  });

  it('keeps the checkout host allow-list', async () => {
    tables.payments = [payment({ metadata: { checkout_url: 'https://example.org/checkout' } })];
    expect((await open(OWN_ID)).status).toBe(400);
  });
});

describe('short code links', () => {
  it('opens exactly the payment whose code it is', async () => {
    tables.payments = [otherPayment(), payment()];
    expect(await open(OWN_CODE)).toEqual({ status: 302, location: checkout('own') });
    expect(await open(OTHER_CODE)).toEqual({ status: 302, location: checkout('other') });
    expect(requests.map(r => r.searchParams.get('id'))).toEqual([`eq.${OWN_ID}`, `eq.${OTHER_ID}`]);
    expect(requests.map(r => r.searchParams.get('status'))).toEqual(['eq.pending', 'eq.pending']);
  });

  it('opens the same payment as its 36-character link', async () => {
    tables.payments = [otherPayment(), payment()];
    expect(await open(OWN_CODE)).toEqual(await open(OWN_ID));
    expect(requests[0].search).toBe(requests[1].search);
  });

  it('does not open for a code of no payment, including one that is not a v4 UUID', async () => {
    tables.payments = [payment()];
    expect((await open('0000000000000000000001')).location).toContain('error=link-expired');
    expect(requests.map(r => r.searchParams.get('id'))).toEqual(['eq.00000000-0000-0000-0000-000000000001']);
  });

  it.each([['lower', OWN_CODE.toLowerCase()], ['upper', OWN_CODE.toUpperCase()]])('is case-sensitive: %s case does not open', async (_name, code) => {
    tables.payments = [payment()];
    expect((await open(code)).location).toContain('error=link-expired');
    expect(requests.some(r => r.searchParams.get('id') === `eq.${OWN_ID}`)).toBe(false);
  });

  it.each(['success', 'failed', 'refunded'])('does not open a %s payment', async status => {
    tables.payments = [payment({ status })];
    expect((await open(OWN_CODE)).location).toContain('error=link-expired');
  });

  it('keeps the checkout host allow-list', async () => {
    tables.payments = [payment({ metadata: { checkout_url: 'https://example.org/checkout' } })];
    expect((await open(OWN_CODE)).status).toBe(400);
  });
});

describe('36-character links', () => {
  it('open in lower and upper case, as before', async () => {
    const id = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
    tables.payments = [payment({ id })];
    expect((await open(id)).location).toBe(checkout('own'));
    await open(id.toUpperCase());
    expect(requests.map(r => r.searchParams.get('id'))).toEqual([`eq.${id}`, `eq.${id.toUpperCase()}`]);
  });
});

describe('references that are not a payment id', () => {
  it('redirects an empty reference home', async () => {
    expect(await open('')).toEqual({ status: 302, location: 'https://www.waaiio.com/' });
    expect(requests).toEqual([]);
  });

  it.each([
    ['plain text', 'not-a-payment'],
    ['letters', 'abcdefgh'],
    ['digits', '1234567890'],
    ['part of an id', OWN_ID.slice(0, 30)],
    ['extra leading character', `1${OWN_ID}`],
    ['extra trailing character', `${OWN_ID}1`],
    ['id without hyphens', OWN_ID.replace(/-/g, '')],
    ['21 characters', OWN_CODE.slice(0, 21)],
    ['21 characters, first removed', OWN_CODE.slice(1)],
    ['23 characters', `${OWN_CODE}0`],
    ['23 characters, zero in front', `0${OWN_CODE}`],
    ['code above the largest id', '7n42DGM5Tflk9n8mt7Fhc8'],
    ['largest 22 characters', 'z'.repeat(22)],
    ['code with -', `${OWN_CODE.slice(0, 21)}-`],
    ['code with _', `${OWN_CODE.slice(0, 21)}_`],
    ['code with =', `${OWN_CODE.slice(0, 20)}%3D%3D`],
    ['code with a space', `${OWN_CODE.slice(0, 21)}%20`],
    ['code with a trailing line break', `${OWN_CODE}%0A`],
    ['id with a trailing line break', `${OWN_ID}%0A`],
    ['code with a full-width digit', `${OWN_CODE.slice(0, 21)}%EF%BC%91`],
    ['code with a dot after it', `${OWN_CODE}.`],
    ['very long', 'a'.repeat(10_000)],
  ])('sends no request: %s', async (_name, ref) => {
    tables.payments = [payment()];
    const res = await open(ref);
    expect(res.status).toBe(302);
    expect(res.location).toContain('error=link-expired');
    expect(requests).toEqual([]);
  });
});

describe('lookup error', () => {
  it('does not open and logs the error code only', async () => {
    failReadOf = 'payments';
    tables.payments = [payment()];
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await open(OWN_ID);
    const output = log.mock.calls.flat().map(String).join('\n');
    log.mockRestore();
    expect(res).toEqual({ status: 302, location: 'https://www.waaiio.com/payment-success?error=link-expired' });
    expect(output).toContain('[PAY-LINK] Payment lookup failed');
    expect(output).toContain('XX000');
    expect(output).not.toContain(OWN_ID);
    expect(output).not.toContain('detail text');
  });
});

describe('new links carry the 22-character code', () => {
  const client = () => createClient(SUPABASE_URL, 'service-key', { auth: { persistSession: false, autoRefreshToken: false } });
  const opts = {
    bookingId: 'booking-1', userId: 'user-1', amount: 5000, referenceCode: 'WA-PY-2828',
    businessName: 'Test Biz', phone: '+2348000000000', countryCode: 'NG' as const,
  };

  beforeEach(() => {
    tables.countries = [{ code: 'NG', payment_gateway: 'paystack', currency_code: 'NGN', is_active: true }];
  });

  it('new checkout', async () => {
    m.gateway.mockImplementation(async () => {
      tables.payments.push(payment({ booking_id: 'booking-1', metadata: {} }));
      return { url: checkout('own'), reference: 'WA-PY-2828' };
    });
    const result = await initializePayment(client() as never, opts as never);
    expect(result).toEqual({ url: `https://www.waaiio.com/api/pay?ref=${OWN_CODE}`, reference: 'WA-PY-2828' });
    tables.payments.push(otherPayment());
    expect((await open(result!.url)).location).toBe(checkout('own'));
  });

  it('reused pending checkout', async () => {
    tables.payments = [payment({ booking_id: 'booking-1' }), otherPayment()];
    const result = await initializePayment(client() as never, opts as never);
    expect(m.gateway).not.toHaveBeenCalled();
    expect(result).toEqual({ url: `https://www.waaiio.com/api/pay?ref=${OWN_CODE}`, reference: 'WA-PY-2828' });
    expect((await open(result!.url)).location).toBe(checkout('own'));
  });

  async function setupRecurring() {
    m.recurringCheckout.mockResolvedValue({ sessionId: 'cs_live_a1B2c3D4e5F6', url: 'https://checkout.stripe.com/c/own' });
    const step = paymentFlow.steps.find(s => s.id === 'setup_recurring')!;
    const sendText = vi.fn();
    const messages = await step.prompt({
      from: '15550000000', supabase: client(), sender: { sendText }, t: async (text: string) => text,
      business: { id: 'biz-1', name: 'Test Biz', country_code: 'US', payment_gateway: 'stripe' },
      session: { user_id: 'user-1', session_data: { amount: 50, recurring_frequency: 'monthly', service_name: 'Plan', payment_reference: 'r' } },
    } as never);
    return { sendText, messages };
  }

  it('recurring setup', async () => {
    const { sendText } = await setupRecurring();
    const text = sendText.mock.calls[0][0].text as string;
    expect(text).toContain(`https://www.waaiio.com/api/pay?ref=${OWN_CODE}\n`);
    expect(tables.payments).toEqual([expect.objectContaining({ id: OWN_ID, gateway_reference: 'cs_live_a1B2c3D4e5F6' })]);
    expect(tables.customer_subscriptions).toHaveLength(1);
  });

  it('recurring setup sends no link and records no subscription when its payment row is not saved', async () => {
    failInsertInto = 'payments';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sendText, messages } = await setupRecurring();
    const output = log.mock.calls.flat().map(String).join('\n');
    log.mockRestore();
    expect(output).toContain('[PAYMENT] Recurring setup payment row not saved');
    expect(output).toContain('XX000');
    expect(output).not.toContain('detail text');
    expect(sendText).not.toHaveBeenCalled();
    expect(tables.customer_subscriptions ?? []).toHaveLength(0);
    expect(messages[0]).toMatchObject({ type: 'buttons', buttons: [{ id: 'retry_recurring' }, { id: 'go_back' }] });
  });
});

describe('balance links carry the balance mark (M587)', () => {
  const client = () => createClient(SUPABASE_URL, 'service-key', { auth: { persistSession: false, autoRefreshToken: false } });
  const stay = {
    reservationId: 'stay-1', userId: 'user-1', amount: 5000, referenceCode: 'WA-PY-2828',
    businessName: 'Test Biz', phone: '+2348000000000', countryCode: 'NG' as const,
  };

  beforeEach(() => {
    tables.countries = [{ code: 'NG', payment_gateway: 'paystack', currency_code: 'NGN', is_active: true }];
  });

  it('a new balance checkout is marked before its link is returned', async () => {
    m.gateway.mockImplementation(async () => {
      tables.payments.push(payment({ reservation_id: 'stay-1', metadata: {} }));
      return { url: checkout('own'), reference: 'WA-PY-2828' };
    });
    const result = await initializePayment(client() as never, { ...stay, balanceRequest: true } as never);
    expect(result).toEqual({ url: `https://www.waaiio.com/api/pay?ref=${OWN_CODE}`, reference: 'WA-PY-2828' });
    expect(tables.payments[0].metadata).toMatchObject({ balance_request: true, checkout_url: checkout('own') });
  });

  it('a reused pending checkout sent as a balance link gets the mark', async () => {
    tables.payments = [payment({ reservation_id: 'stay-1' })];
    const result = await initializePayment(client() as never, { ...stay, balanceRequest: true } as never);
    expect(m.gateway).not.toHaveBeenCalled();
    expect(result?.url).toBe(`https://www.waaiio.com/api/pay?ref=${OWN_CODE}`);
    expect(tables.payments[0].metadata).toMatchObject({ balance_request: true, checkout_url: checkout('own') });
  });

  it('no link when the mark cannot be saved on a reused checkout', async () => {
    tables.payments = [payment({ reservation_id: 'stay-1' })];
    failUpdateOf = 'payments';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await initializePayment(client() as never, { ...stay, balanceRequest: true } as never);
    log.mockRestore();
    expect(result).toBeNull();
    expect(tables.payments[0].metadata).not.toHaveProperty('balance_request');
  });

  it('a checkout that is not a balance link is not marked', async () => {
    m.gateway.mockImplementation(async () => {
      tables.payments.push(payment({ reservation_id: 'stay-1', metadata: {} }));
      return { url: checkout('own'), reference: 'WA-PY-2828' };
    });
    await initializePayment(client() as never, stay as never);
    expect(tables.payments[0].metadata).not.toHaveProperty('balance_request');
  });
});
