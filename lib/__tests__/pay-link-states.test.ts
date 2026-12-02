/**
 * States a tapped pay link shows (slice 1): the real route and the real Supabase client run over an
 * in-memory REST stand-in, so assertions see the actual requests and the actual answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/pay/route';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { postgrestStandIn, readRows, SUPABASE_URL, type Row } from './helpers/pay-link-postgrest';

const P = '11111111-1111-4111-8111-111111111111';
const SIBLING = '22222222-2222-4222-8222-222222222222';
const T = '33333333-3333-4333-8333-333333333333';
const OTHER_T = '44444444-4444-4444-8444-444444444444';
const BIZ = '55555555-5555-4555-8555-555555555555';
const OTHER_BIZ = '66666666-6666-4666-8666-666666666666';
const CAMPAIGN = '77777777-7777-4777-8777-777777777777';
const UNAVAILABLE = 'https://www.waaiio.com/payment-success?error=link-expired';
const CHECKOUT = 'https://checkout.paystack.com/own';
const OPENS = { status: 302, location: CHECKOUT };
const TODAY = { status: 302, location: UNAVAILABLE };

let tables: Record<string, Row[]>;
let failReadOf: string | null;
let rest: ReturnType<typeof postgrestStandIn>;
let visitor = 0;

type Kind = 'order' | 'booking' | 'ticket' | 'stay' | 'invoice';
const KINDS: Kind[] = ['order', 'booking', 'ticket', 'stay', 'invoice'];
const PART_PAYABLE: Kind[] = ['order', 'booking', 'ticket', 'stay'];
const tableOf = { order: 'orders', booking: 'bookings', ticket: 'bookings', stay: 'reservations', invoice: 'invoices' };
const columnOf = { order: 'order_id', booking: 'booking_id', ticket: 'booking_id', stay: 'reservation_id', invoice: 'invoice_id' };

function payment(overrides: Row = {}): Row {
  return {
    id: P, business_id: BIZ, status: 'pending', gateway: 'paystack', gateway_status: 'pending',
    gateway_reference: 'WA-REF-1', finalization_completed_at: null, deleted_at: null,
    booking_id: null, order_id: null, invoice_id: null, reservation_id: null, campaign_id: null,
    amount: 5000, refund_amount: 0, metadata: { checkout_url: CHECKOUT }, ...overrides,
  };
}

function thing(kind: Kind, overrides: Row = {}): Row {
  return {
    id: T, business_id: BIZ, status: kind === 'invoice' ? 'sent' : 'pending', deleted_at: null, total_amount: 5000,
    flow_type: kind === 'ticket' ? 'ticketing' : 'scheduling', ...overrides,
  };
}

/** A payment P for a thing T, with the state switch on. */
function given(kind: Kind, p: Row = {}, t: Row = {}, siblings: Row[] = []) {
  tables[tableOf[kind]] = [thing(kind, t)];
  tables.payments = [
    payment({ [columnOf[kind]]: T, ...p }),
    ...siblings.map(s => payment({ id: SIBLING, [columnOf[kind]]: T, ...s })),
  ];
}

const request = (ref: string, ip = `visitor-${visitor++}`) =>
  new NextRequest(`https://www.waaiio.com/api/pay?ref=${ref}`, { headers: { 'x-forwarded-for': ip } });

async function tap(ref = encodePaymentId(P)) {
  const res = await GET(request(ref));
  return { status: res.status, location: res.headers.get('location') ?? '' };
}

async function page(ref = encodePaymentId(P)) {
  const res = await GET(request(ref));
  const html = await res.text();
  return {
    status: res.status, html, headers: res.headers,
    heading: /<h1>(.*?)<\/h1>/.exec(html)?.[1].replace(/&#039;/g, "'"),
  };
}

const full = async (res: Response) => ({ status: res.status, headers: [...res.headers].sort(), body: await res.text() });

beforeEach(() => {
  tables = {
    platform_settings: [{ key: 'pay_link_states', value: true }],
    businesses: [{ id: BIZ, name: 'Ace & Co', is_whitelabel: false }, { id: OTHER_BIZ, name: 'Other', is_whitelabel: false }],
    payments: [],
  };
  failReadOf = null;
  rest = postgrestStandIn(read => {
    if (failReadOf === read.table) throw new Error('read failed');
    return readRows(tables, read);
  });
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.stubEnv('STRIPE_SECRET_KEY', 'stripe-test-value');
  vi.stubGlobal('fetch', vi.fn(rest.fetchStub));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  // Every case: reads only, and nothing but the database is called.
  expect(new Set(rest.log.methods)).toSatisfy((m: Set<string>) => [...m].every(x => x === 'GET'));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Where the money goes, as the payment row records it. */
const ROUTES: [string, Row][] = [
  ['Waaiio Paystack', { gateway: 'paystack', metadata: { checkout_url: CHECKOUT, byo: false } }],
  ['Paystack split', { gateway: 'paystack', metadata: { checkout_url: CHECKOUT, payment_origin: 'platform', provider_account_id: 'ACCT_1', provider_split: 'paystack_subaccount' } }],
  ["merchant's own Paystack", { gateway: 'paystack', metadata: { checkout_url: CHECKOUT, byo: true } }],
  ['Waaiio Stripe', { gateway: 'stripe', metadata: { checkout_url: 'https://checkout.stripe.com/c/own' } }],
  ['Stripe Connect split', { gateway: 'stripe', metadata: { checkout_url: 'https://checkout.stripe.com/c/own', connect: true, connect_account_id: 'acct_1' } }],
];

describe.each(ROUTES)('custody route: %s', (_name, route) => {
  const opens = { status: 302, location: (route.metadata as Row).checkout_url as string };

  it.each(KINDS)('an open %s opens its provider page exactly as with the switch off', async kind => {
    given(kind, route);
    expect(await tap()).toEqual(opens);
    tables.platform_settings = [];
    expect(await tap()).toEqual(opens);
    expect(rest.log.otherHosts).toEqual([]);
  });

  it.each(KINDS)('a paid %s link says it has been paid', async kind => {
    given(kind, { ...route, status: 'success', gateway_status: 'success', finalization_completed_at: '2026-11-30T10:00:00Z' },
      { status: kind === 'invoice' ? 'paid' : 'confirmed' });
    expect((await page()).heading).toBe('This link has been paid');
  });

  it.each(KINDS)('a closed %s does not open', async kind => {
    given(kind, route, { status: 'cancelled' });
    expect((await page()).heading).toBe(`This ${kind} is closed`);
  });

  it.each(KINDS)('a %s paid another way does not open', async kind => {
    given(kind, route, kind === 'invoice' ? { status: 'paid' } : { status: 'confirmed' },
      [{ status: 'success', gateway_status: 'success', gateway: 'bank_transfer' }]);
    expect((await page()).heading).toBe(`This ${kind} has already been paid`);
  });

  it('an order whose time ran out says so', async () => {
    given('order', { ...route, status: 'failed', gateway_status: 'stale_order_cancelled' }, { status: 'cancelled' });
    expect((await page()).heading).toBe('This payment link has timed out');
  });

  it('a refunded payment says so', async () => {
    given('order', { ...route, status: 'refunded' }, { status: 'cancelled' });
    expect((await page()).heading).toBe('This payment was refunded');
  });
});

describe('row 2: Waaiio is not certain', () => {
  it.each([
    'review_required:identity_persist_failed', 'dispatched_quarantine', 'dispatched_quarantine:idempotency_expired',
    'amount_mismatch', 'currency_mismatch', 'missing_reference', 'stripe_error:timeout', '', 'success',
  ])('a pending payment marked "%s" does not open', async gateway_status => {
    given('order', { gateway_status });
    expect(await tap()).toEqual(TODAY);
  });

  it.each(KINDS)('another payment for the same %s is under review', async kind => {
    for (const p of [{}, { status: 'refunded' }, { status: 'success', finalization_completed_at: 'x' },
      { status: 'failed', gateway_status: 'expired', gateway: 'stripe' }]) {
      given(kind, p, {}, [{ status: 'failed', gateway_status: 'review_required:late' }]);
      expect(await tap()).toEqual(TODAY);
    }
  });

  it('an order payment linked only through its metadata counts too', async () => {
    given('order', {}, {}, [{ order_id: null, metadata: { order_id: T }, gateway_status: 'review_required:late' }]);
    expect(await tap()).toEqual(TODAY);
  });

  it("another business's review mark is ignored", async () => {
    given('order', {}, {}, [{ business_id: OTHER_BIZ, gateway_status: 'review_required:late' }]);
    expect(await tap()).toEqual(OPENS);
  });
});

describe('rows 3 and 4: refunded and paid', () => {
  it.each([
    ['being finished', { finalization_completed_at: null }, {}],
    ['on a cancelled order', { finalization_completed_at: 'x' }, { status: 'cancelled' }],
    ['on a deleted order', { finalization_completed_at: 'x' }, { deleted_at: '2026-11-30T10:00:00Z' }],
  ])('a success %s shows the general page', async (_n, p, t) => {
    given('order', { status: 'success', gateway_status: 'success', ...p }, t);
    expect(await tap()).toEqual(TODAY);
  });

  it('a partly refunded payment is still "paid"', async () => {
    given('order', { status: 'success', finalization_completed_at: 'x', refund_amount: 1000 }, { status: 'confirmed' });
    expect((await page()).heading).toBe('This link has been paid');
  });

  it('works without a thing (donation, stand-alone)', async () => {
    tables.payments = [payment({ status: 'success', finalization_completed_at: 'x', campaign_id: CAMPAIGN })];
    expect((await page()).heading).toBe('This link has been paid');
    tables.payments = [payment({ status: 'refunded' })];
    expect((await page()).heading).toBe('This payment was refunded');
  });
});

describe('row 5: closed and timed out', () => {
  it.each(['order', 'booking'] as Kind[])('a deleted %s is closed', async kind => {
    given(kind, {}, { deleted_at: '2026-11-30T10:00:00Z' });
    expect((await page()).heading).toBe(`This ${kind} is closed`);
  });

  it.each([
    'failed', 'expired', 'provider_terminal_expired', 'Stale_order_cancelled', 'stale_order_cancelled ', 'stale_order_cancelled:x', 'Declined: timed out',
  ])('an order cancelled with "%s" is closed, not timed out', async gateway_status => {
    given('order', { status: 'failed', gateway_status, gateway: 'stripe' }, { status: 'cancelled' });
    expect((await page()).heading).toBe('This order is closed');
  });

  it.each(['booking', 'ticket', 'stay', 'invoice'] as Kind[])('only orders time out: %s', async kind => {
    given(kind, { status: 'failed', gateway_status: 'stale_order_cancelled' }, { status: 'cancelled' });
    expect((await page()).heading).toBe(`This ${kind} is closed`);
  });

  it('a reopened order follows its current status', async () => {
    given('order', { status: 'failed', gateway_status: 'stale_order_cancelled' }, { status: 'pending' });
    expect(await tap()).toEqual(TODAY);
  });
});

describe('row 6: paid another way, by the real balance', () => {
  const paid = { status: 'success', gateway_status: 'success' };

  describe.each(PART_PAYABLE)('%s', kind => {
    it.each<[string, Row, Row, Row[]]>([
      ['deposit paid, balance due', {}, {}, [{ ...paid, amount: 2000 }]],
      ['other payment partly refunded', {}, {}, [{ ...paid, refund_amount: 1 }]],
      ['other payment fully refunded', {}, {}, [{ ...paid, status: 'refunded', refund_amount: 5000 }]],
      ['other payment not paid', {}, {}, [{ status: 'failed', gateway_status: 'failed' }]],
      ['total 0', {}, { total_amount: 0 }, [paid]],
      ['total empty', {}, { total_amount: null }, [paid]],
      ['no other payment, total 0', {}, { total_amount: 0 }, []],
      ["another business's payment", {}, {}, [{ ...paid, business_id: OTHER_BIZ }]],
      ["part paid here, the rest by another business's payment", {}, {}, [{ ...paid, amount: 2000 }, { ...paid, id: OTHER_T, business_id: OTHER_BIZ }]],
    ])('opens: %s', async (_n, p, t, siblings) => {
      given(kind, p, t, siblings);
      expect(await tap()).toEqual(OPENS);
    });

    it('deposit and balance paid by two payments', async () => {
      given(kind, {}, {}, [{ ...paid, amount: 2000 }, { ...paid, id: OTHER_T, amount: 3000 }]);
      expect((await page()).heading).toBe(`This ${kind} has already been paid`);
    });

    it('also for a failed link of a paid thing', async () => {
      given(kind, { status: 'failed', gateway: 'stripe', gateway_status: 'expired' }, {}, [paid]);
      expect((await page()).heading).toBe(`This ${kind} has already been paid`);
    });
  });

  it('a part-paid invoice opens', async () => {
    given('invoice', {}, { status: 'sent' }, [paid]);
    expect(await tap()).toEqual(OPENS);
  });

  it('opens when the balance cannot be computed', async () => {
    given('booking', {}, {}, [paid]);
    let reads = 0;
    rest = postgrestStandIn(read => {
      if (read.table === 'bookings' && ++reads > 1) throw new Error('balance read failed');
      return readRows(tables, read);
    });
    vi.stubGlobal('fetch', vi.fn(rest.fetchStub));
    expect(await tap()).toEqual(OPENS);
    expect(reads).toBe(2);
  });
});

describe('rows 7 and 8: failed payments', () => {
  const stripe = { status: 'failed', gateway: 'stripe' };

  describe.each(['expired', 'provider_terminal_expired'])('Stripe %s', gateway_status => {
    it.each(KINDS)('%s', async kind => {
      given(kind, { ...stripe, gateway_status });
      expect((await page()).heading).toBe('This payment link has timed out');
    });

    it.each<[string, Row]>([
      ['donation', { campaign_id: CAMPAIGN }], ['stand-alone', {}],
      ['recurring setup', { booking_id: T, metadata: { type: 'recurring_setup', stripe_session_id: 'cs_1' } }],
    ])('%s', async (_n, p) => {
      tables.payments = [payment({ ...stripe, gateway_status, ...p })];
      expect((await page()).heading).toBe('This payment link has timed out');
    });
  });

  it.each<[string, Row]>([
    ['Paystack expired', { status: 'failed', gateway: 'paystack', gateway_status: 'expired' }],
    ['provider free text', { ...stripe, gateway_status: 'Session expired' }],
    ['upper case', { ...stripe, gateway_status: 'Expired' }],
    ['declined', { ...stripe, gateway_status: 'card_declined' }],
    ['review mark', { ...stripe, gateway_status: 'review_required:late' }],
  ])('general page: %s', async (_n, p) => {
    given('order', p);
    expect(await tap()).toEqual(TODAY);
  });
});

describe('row 9: opens as today', () => {
  it.each<[string, Row]>([
    ['donation', { campaign_id: CAMPAIGN }], ['stand-alone', {}], ['payment without a business', { business_id: null }],
    ['recurring setup of a paid booking', { booking_id: T, metadata: { type: 'recurring_setup', checkout_url: CHECKOUT } }],
  ])('%s', async (_n, p) => {
    tables.bookings = [thing('booking', { status: 'cancelled' })];
    tables.payments = [payment(p), payment({ id: SIBLING, booking_id: T, status: 'success' })];
    expect(await tap()).toEqual(OPENS);
  });

  it("one donor's payment never affects another donor's link", async () => {
    tables.campaigns = [{ id: CAMPAIGN, business_id: BIZ, status: 'ended' }];
    tables.payments = [payment({ campaign_id: CAMPAIGN }),
      payment({ id: SIBLING, campaign_id: CAMPAIGN, gateway_status: 'review_required:late' }),
      payment({ id: OTHER_T, campaign_id: CAMPAIGN, status: 'success' })];
    expect(await tap()).toEqual(OPENS);
    expect(await tap(encodePaymentId(SIBLING))).toEqual(TODAY);
    expect(rest.log.requests.some(r => r.pathname.endsWith('/campaigns'))).toBe(false);
  });

  it.each(['confirmed', 'completed', 'no_show', 'in_progress'])('a booking that is %s with a balance due opens', async status => {
    given('booking', {}, { status });
    expect(await tap()).toEqual(OPENS);
  });

  it.each(['draft', 'sent', 'viewed', 'overdue'])('an invoice that is %s opens', async status => {
    given('invoice', {}, { status });
    expect(await tap()).toEqual(OPENS);
  });

  it('a suspended shop opens', async () => {
    Object.assign(tables.businesses[0], { status: 'suspended', messaging_suspended: true });
    given('order');
    expect(await tap()).toEqual(OPENS);
  });

  it.each<[string, string, string]>([
    ['flutterwave', 'https://checkout.flutterwave.com/v3/x', 'flutterwave'],
    ['square', 'https://squareup.com/pay/x', 'square'],
    ['paypal', 'https://www.paypal.com/checkoutnow', 'paypal'],
  ])('%s', async (gateway, url) => {
    given('order', { gateway, metadata: { checkout_url: url } });
    expect(await tap()).toEqual({ status: 302, location: url });
  });

  it('keeps the host list, the Paystack access code and the one Stripe read', async () => {
    given('order', { metadata: { checkout_url: 'https://example.org/x' } });
    expect((await tap()).status).toBe(400);
    given('order', { metadata: { access_code: 'ac_1' } });
    expect((await tap()).location).toBe('https://checkout.paystack.com/ac_1');
    expect(rest.log.otherHosts).toEqual([]);
    given('order', { gateway: 'stripe', metadata: { stripe_session_id: 'cs_1' } });
    expect((await tap()).location).toBe('https://checkout.stripe.com/c/fallback');
    expect(rest.log.otherHosts).toEqual(['https://api.stripe.com']);
  });

  it('opens a legacy order payment linked through its metadata, and closes it with the order', async () => {
    tables.orders = [thing('order')];
    tables.payments = [payment({ metadata: { checkout_url: CHECKOUT, order_id: T } })];
    expect(await tap()).toEqual(OPENS);
    tables.orders = [thing('order', { status: 'cancelled' })];
    expect((await page()).heading).toBe('This order is closed');
  });
});

describe('row 10 and every other doubt: one identical answer', () => {
  async function answer(prepare: () => void, ref = encodePaymentId(P)) {
    prepare();
    return full(await GET(request(ref)));
  }

  it('unknown, malformed, deleted, foreign, uncertain and failed lookups', async () => {
    const reference = await answer(() => {});
    expect(reference).toMatchObject({ status: 302, body: '' });
    const cases: [string, () => void, string?][] = [
      ['malformed', () => given('order'), 'not-a-payment'],
      ['deleted payment', () => given('order', { deleted_at: '2026-11-30T10:00:00Z' })],
      ['thing of another business', () => given('order', {}, { business_id: OTHER_BIZ })],
      ['paid thing of another business', () => given('order', { status: 'success', finalization_completed_at: 'x' }, { business_id: OTHER_BIZ })],
      ['cancelled thing of another business', () => given('order', {}, { business_id: OTHER_BIZ, status: 'cancelled' })],
      ['thing that does not exist', () => { given('order'); tables.orders = []; }],
      ['two order ids that differ', () => given('order', { metadata: { checkout_url: CHECKOUT, order_id: OTHER_T } })],
      ['two things', () => given('order', { booking_id: OTHER_T })],
      ['payment without a business, with a thing', () => given('order', { business_id: null }, { business_id: null })],
      ['under review', () => given('order', { gateway_status: 'review_required:x' })],
      ['unfinished success', () => given('order', { status: 'success' })],
      ['failed', () => given('order', { status: 'failed', gateway_status: 'failed' })],
      ['status that does not exist today', () => given('order', { status: 'abandoned' })],
      ['no business name to show', () => { given('order', {}, { status: 'cancelled' }); tables.businesses = []; }],
      ['empty business name', () => { given('order', {}, { status: 'cancelled' }); tables.businesses = [{ id: BIZ, name: ' ', is_whitelabel: false }]; }],
    ];
    for (const [name, prepare, ref] of cases) {
      tables.businesses = [{ id: BIZ, name: 'Ace', is_whitelabel: false }];
      expect(await answer(prepare, ref), name).toEqual(reference);
    }
  });

  it.each(['payments', 'orders', 'businesses'])('a failed read of %s', async table => {
    given('order', {}, { status: 'cancelled' });
    failReadOf = table;
    expect(await tap()).toEqual(TODAY);
  });

  it('a failed read never logs the code, the id or the detail', async () => {
    given('order');
    failReadOf = 'payments';
    const lines: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args.map(String).join(' ')); });
    }
    await tap();
    expect(lines.join('\n')).toContain('pay-link');
    for (const secret of [P, encodePaymentId(P), 'detail text']) expect(lines.join('\n')).not.toContain(secret);
  });
});

describe('the code', () => {
  it('22 and 36 characters, in either case of the long form, give the same state', async () => {
    given('order', {}, { status: 'cancelled' });
    const [a, b, c] = [await page(), await page(P), await page(P.toUpperCase())];
    expect(a.heading).toBe('This order is closed');
    expect([b.html, c.html]).toEqual([a.html, a.html]);
  });

  it('is decoded before any lookup', async () => {
    for (const ref of ['not-a-payment', encodePaymentId(P).slice(1), `${P}1`, 'z'.repeat(22)]) await tap(ref);
    expect(rest.log.requests).toEqual([]);
  });

  it('the address text decides nothing', async () => {
    given('order');
    const url = `https://www.waaiio.com/api/pay?ref=${encodePaymentId(P)}&state=closed&status=success&biz=x`;
    const res = await GET(new NextRequest(url, { headers: { 'x-forwarded-for': 'address-text' } }));
    expect(res.headers.get('location')).toBe(CHECKOUT);
  });
});

describe('state page answer', () => {
  it('has the agreed status and headers', async () => {
    given('order', {}, { status: 'cancelled' });
    const { status, headers, html } = await page();
    expect(status).toBe(200);
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(Object.fromEntries(headers)).toEqual({
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer',
    });
  });

  it('holds no code, id, address, metadata, amount, customer detail, script, link or button', async () => {
    given('order', { metadata: { checkout_url: CHECKOUT, reference_code: 'WA-REF-1', customer_phone: '+15550000000' } },
      { status: 'cancelled', customer_name: 'Pat Doe', total_amount: 987654 });
    const { html } = await page();
    for (const secret of [P, encodePaymentId(P), T, BIZ, CHECKOUT, 'WA-REF-1', '+15550000000', 'Pat Doe', '987654']) expect(html).not.toContain(secret);
    expect(html).not.toMatch(/<script|<a[\s>]|href|src=|<button|<form|<img|https?:|\son\w+=/i);
  });

  it('escapes the business name', async () => {
    tables.businesses[0].name = `<img src=x onerror=alert(1)> "A" & 'B'`;
    given('order', {}, { status: 'cancelled' });
    const { html } = await page();
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &quot;A&quot; &amp; &#039;B&#039;');
    expect(html).not.toContain('<img');
  });

  it.each([[false, true], [true, false]])('white-label business %s: Waaiio line %s', async (whiteLabel, shown) => {
    tables.businesses[0].is_whitelabel = whiteLabel;
    given('order', {}, { status: 'cancelled' });
    expect((await page()).html.includes('Powered by Waaiio')).toBe(shown);
  });

  it('shares the one limit of 30 a minute per address with opening links', async () => {
    given('order', {}, { status: 'cancelled' });
    const answers: number[] = [];
    for (let i = 0; i < 31; i++) answers.push((await GET(request(encodePaymentId(P), 'one-address'))).status);
    expect(answers).toEqual([...Array(30).fill(200), 429]);
  });

  it('reads only the columns it needs', async () => {
    given('order', {}, { status: 'cancelled' });
    await page();
    const columns = rest.log.requests.map(r => `${r.pathname.split('/').pop()}:${r.searchParams.get('select')}`).join(' ');
    expect(columns).not.toMatch(/\*|user_id|phone|email|guest|customer|access_token|secret/);
    expect(rest.log.otherHosts).toEqual([]);
  });
});

describe('switch', () => {
  const closedThing = () => given('order', {}, { status: 'cancelled' });

  it.each<[string, () => void]>([
    ['missing', () => { tables.platform_settings = []; }],
    ['off', () => { tables.platform_settings = [{ key: 'pay_link_states', value: false }]; }],
    ['null', () => { tables.platform_settings = [{ key: 'pay_link_states', value: null }]; }],
    ['not a true/false value', () => { tables.platform_settings = [{ key: 'pay_link_states', value: 'true' }]; }],
    ['another key', () => { tables.platform_settings = [{ key: 'signup_open', value: true }]; }],
    ['unreadable', () => { failReadOf = 'platform_settings'; }],
  ])('%s: exactly as before', async (_n, prepare) => {
    closedThing();
    prepare();
    expect(await tap()).toEqual(OPENS);
    const reads = rest.log.requests.filter(r => !r.pathname.endsWith('/platform_settings'));
    expect(reads).toHaveLength(1);
    expect(reads[0].searchParams.get('status')).toBe('eq.pending');
    given('order', { status: 'success', finalization_completed_at: 'x' });
    expect(await tap()).toEqual(TODAY);
    given('order', { gateway_status: 'review_required:x' });
    expect(await tap()).toEqual(OPENS);
  });
});
