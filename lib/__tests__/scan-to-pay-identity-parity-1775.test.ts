/**
 * #1775: a Scan to Pay payment records who holds the money exactly as the shared checkout does.
 *
 * Both real checkouts run for the same routing answer, one custody route at a time: the
 * Scan to Pay route (`app/api/pay-link/pay/route.ts`) and the shared checkout's identity write
 * (`initializePayment`, `lib/bot/flows/shared/payment.ts`). Both use the real Supabase client
 * against one in-memory PostgREST stand-in behind `fetch`, so the rows compared are the rows
 * each checkout actually wrote. The rows then go through the real readers of that identity:
 * payment routing (Waaiio's fee row and the admin "who holds the money" label), saved-card
 * offer eligibility and late-payment custody.
 *
 * Out of scope here: `payment_authority_version` (a Scan to Pay row stays on the v0 path).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import type { StripeRoutingAuthority } from '@/lib/payments/resolve-stripe-routing';

const m = vi.hoisted(() => ({
  gateway: { name: 'paystack', initializePayment: null as unknown as (...a: unknown[]) => Promise<unknown> },
  routing: null as unknown as Record<string, unknown>,
}));

vi.mock('@/lib/payments/factory', () => ({ getPaymentGateway: () => m.gateway, getPaymentGatewayByName: () => m.gateway }));
vi.mock('@/lib/payments/resolve-stripe-routing', () => ({ resolvePaymentRoutingAuthority: async () => m.routing }));
vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: async () => ({ gateway: m.gateway.name, currency: 'USD', source: 'country_default' }),
  resolveCountryGateway: async () => ({ gateway: m.gateway.name, currency: 'USD', source: 'country_default' }),
  reconcileNullGateways: async () => ({ updated: 0, errors: [] }),
}));
vi.mock('@/lib/payments/customerFeeWriter', () => ({
  resolveCustomerFeeForPayment: async () => ({ fee: null, code: null, configVersionId: null }),
  customerFeePolicyStillCurrent: async () => true,
}));
vi.mock('@/lib/customer-block', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  webCheckoutBlocked: async () => false,
}));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'synthetic' }));
vi.mock('@/lib/constants', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrencyCode: () => 'USD',
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => client() }));

type Row = Record<string, any>;
const SUPABASE_URL = 'http://supabase.test';
const BIZ = '44444444-4444-4444-8444-444444444444';
let tables: Record<string, Row[]>;
let serial = 0;
const client = () => createClient(SUPABASE_URL, 'service-key', { auth: { persistSession: false, autoRefreshToken: false } });

function matches(row: Row, column: string, filter: string): boolean {
  const [root, key] = column.split('->>');
  const value = key ? (row[root] as Row | undefined)?.[key] : row[root];
  const op = filter.slice(0, filter.indexOf('.'));
  const operand = filter.slice(op.length + 1);
  if (op === 'eq') return String(value) === operand;
  if (op === 'neq') return String(value) !== operand;
  if (op === 'is') return operand === 'null' ? value == null : String(value) === operand;
  if (op === 'in') return operand.slice(1, -1).split(',').includes(String(value));
  return true; // range and order-style filters are not what this file checks
}

async function postgrest(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.origin !== SUPABASE_URL) throw new Error(`unexpected request to ${url.origin}`);
  const name = url.pathname.replace('/rest/v1/', '');
  if (name === 'rpc/reserve_merchant_tax_payment_980') return json({ taxable: false });
  if (name.startsWith('rpc/')) return json(null);
  const one = new Headers(init?.headers).get('Accept')?.includes('vnd.pgrst.object');
  const table = (tables[name] ??= []);
  let rows: Row[];
  if (init?.method === 'POST') {
    const row = { id: `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`, created_at: new Date().toISOString(), ...JSON.parse(String(init.body)) };
    table.push(row);
    rows = [row];
  } else {
    rows = table.filter(row => [...url.searchParams].every(([k, v]) =>
      ['select', 'order', 'limit', 'columns', 'offset'].includes(k) || matches(row, k, v)));
    if (init?.method === 'PATCH') rows.forEach(row => Object.assign(row, JSON.parse(String(init.body))));
  }
  if (one) return rows.length === 1 ? json(rows[0]) : json({ code: 'PGRST116', message: 'not one row' }, 406);
  return json(rows);
}

const base: StripeRoutingAuthority = {
  classification: 'platform', compatible: true, paymentOrigin: 'platform', stripeAccountId: null, platformFeeAmount: 0,
  providerConnectionId: null, payoutAccountId: null, isByo: false, connectAccountId: null, subaccountCode: null,
  byoSecretKey: null, byoPlatformSubaccount: null, byoBusinessId: null, squareMerchantId: null, squareAccessToken: null, feeBasis: null,
};

/** Every custody route the routing authority can answer, with synthetic account ids. */
const ROUTES: Array<{ name: string; gateway: string; routing: Partial<StripeRoutingAuthority>; origin: string; account?: string }> = [
  { name: 'Waaiio-owned Paystack', gateway: 'paystack', routing: {}, origin: 'platform' },
  { name: 'Waaiio-owned Stripe', gateway: 'stripe', routing: {}, origin: 'platform' },
  { name: 'merchant-connected Paystack split', gateway: 'paystack', routing: { classification: 'platform_subaccount', subaccountCode: 'ACCT_synthetic', payoutAccountId: 'payout-1' }, origin: 'platform', account: 'ACCT_synthetic' },
  { name: 'merchant own Paystack account', gateway: 'paystack', routing: { classification: 'byo', isByo: true, byoBusinessId: BIZ, byoSecretKey: 'sk_synthetic', providerConnectionId: 'cred-1' }, origin: 'byo' },
  { name: 'merchant Stripe Connect', gateway: 'stripe', routing: { classification: 'connect', connectAccountId: 'acct_connect_synthetic', providerConnectionId: 'cred-2' }, origin: 'connect', account: 'acct_connect_synthetic' },
  { name: 'direct-split Stripe', gateway: 'stripe', routing: { stripeAccountId: 'acct_direct_synthetic', platformFeeAmount: 3, payoutAccountId: 'payout-2' }, origin: 'connect', account: 'acct_direct_synthetic' },
  { name: 'direct-split Square', gateway: 'square', routing: { squareMerchantId: 'sq_merchant_synthetic', squareAccessToken: 'sq_token_synthetic', payoutAccountId: 'payout-3' }, origin: 'connect' },
];

/**
 * The identity fields the issue is about, as written on the row. (The byo/connect flags are written
 * by the shared checkout's provider adapter, which is a stand-in here, so they are not compared.)
 */
const identity = (row: Row) => ({
  payment_origin: row.metadata?.payment_origin,
  provider_account_id: row.metadata?.provider_account_id,
  provider_connection_id: row.metadata?.provider_connection_id,
  provider_split: row.metadata?.provider_split,
});

async function scanToPay(): Promise<Row> {
  tables.payments = tables.payments.filter(r => r.metadata?.source !== 'scan_to_pay');
  tables.payment_links = [{ id: 'link-1', token: 'synthetic-token', title: 'Synthetic', amount: null, currency: 'USD', uses_count: 0,
    expires_at: null, max_uses: null, business_id: BIZ, is_active: true,
    businesses: { name: 'Shop', country_code: 'US', payment_gateway: m.gateway.name, status: 'active', payment_channels: null } }];
  const { POST } = await import('@/app/api/pay-link/pay/route');
  const res = await POST(new NextRequest('http://localhost/api/pay-link/pay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'synthetic-token', amount: 40, customer_name: 'Guest', customer_phone: '+2348012345678' }),
  }));
  expect(res.status).toBe(200);
  const rows = tables.payments.filter(r => r.metadata?.source === 'scan_to_pay');
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function sharedCheckout(): Promise<Row> {
  const { initializePayment } = await import('@/lib/bot/flows/shared/payment');
  const result = await initializePayment(client() as never, {
    bookingId: 'booking-1', userId: 'user-1', amount: 40, referenceCode: `WA-SH-${serial}`, businessName: 'Shop',
    phone: '+2348012345678', countryCode: 'US', businessId: BIZ,
  } as never);
  expect(result?.url).toBeTruthy();
  const rows = tables.payments.filter(r => r.booking_id === 'booking-1');
  expect(rows).toHaveLength(1);
  return rows[0];
}

// The route and the shared checkout are large modules: load them once, outside any one test's time.
beforeAll(async () => {
  await Promise.all([import('@/app/api/pay-link/pay/route'), import('@/lib/bot/flows/shared/payment'),
    import('@/lib/payments/late-payment-custody'), import('@/lib/payments/saved-card-offer')]);
}, 120_000);

beforeEach(() => {
  tables = { payments: [], businesses: [{ id: BIZ, name: 'Shop', country_code: 'US', payment_channels: null, status: 'active' }],
    countries: [{ code: 'US', payment_gateway: 'stripe', currency_code: 'USD', is_active: true }] };
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  vi.stubGlobal('fetch', vi.fn(postgrest));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe.each(ROUTES)('$name: Scan to Pay records the same identity as the shared checkout', ({ gateway, routing, origin, account }) => {
  async function bothRows() {
    m.gateway.name = gateway;
    m.routing = { ...base, ...routing };
    m.gateway.initializePayment = async (opts: unknown) => {
      const o = opts as { referenceCode: string; existingPaymentId?: string; bookingId?: string };
      // The shared checkout's adapter writes its own row; Scan to Pay passes the row it already wrote.
      if (!o.existingPaymentId) {
        tables.payments.push({ id: `00000000-0000-4000-9000-${String(++serial).padStart(12, '0')}`, business_id: BIZ, booking_id: 'booking-1', gateway, gateway_reference: `ref-${o.referenceCode}`,
          status: 'pending', amount: 40, metadata: {} });
      }
      return { url: `https://checkout.example/${o.referenceCode}`, reference: `ref-${o.referenceCode}` };
    };
    return { scan: await scanToPay(), shared: await sharedCheckout() };
  }

  it('the same origin, provider account and connection', async () => {
    const { scan, shared } = await bothRows();
    expect(identity(scan)).toEqual(identity(shared));
    expect(scan.metadata.payment_origin).toBe(origin);
    expect(scan.metadata.provider_account_id).toBe(account);
    // Out of scope (#1775): Scan to Pay keeps the v0 authority path.
    expect(scan.payment_authority_version).toBeUndefined();
  });

  it('the same answer from every reader of that identity', async () => {
    const { scan, shared } = await bothRows();
    const { derivePaymentRouting } = await import('@/lib/payments/payment-routing');
    const { decideLateCustody } = await import('@/lib/payments/late-payment-custody');
    const { checkSavedCardOfferEligibility } = await import('@/lib/payments/saved-card-offer');
    const readers = async (row: Row) => {
      const paid: Row = { ...row, status: 'success' };
      tables.payments = [paid];
      return {
        routing: derivePaymentRouting(paid),
        late: await decideLateCustody(client() as never, paid as never),
        savedCard: await checkSavedCardOfferEligibility(client() as never, paid.id, '+2348012345678', BIZ),
      };
    };
    expect(await readers(scan)).toEqual(await readers(shared));
  });
});

describe('the two custody routes keep their answers', () => {
  const readersOf = async (route: (typeof ROUTES)[number]) => {
    m.gateway.name = route.gateway;
    m.routing = { ...base, ...route.routing };
    m.gateway.initializePayment = async (opts: unknown) => {
      const o = opts as { referenceCode: string };
      return { url: `https://checkout.example/${o.referenceCode}`, reference: `ref-${o.referenceCode}` };
    };
    const row: Row = { ...(await scanToPay()), status: 'success' };
    const { derivePaymentRouting } = await import('@/lib/payments/payment-routing');
    const { decideLateCustody } = await import('@/lib/payments/late-payment-custody');
    return { routing: derivePaymentRouting(row), late: (await decideLateCustody(client() as never, row as never)).custody };
  };

  it('Waaiio-owned: still Waaiio\'s money, settled by admin', async () => {
    expect(await readersOf(ROUTES[0])).toEqual({ routing: undefined, late: 'waaiio_held' });
    expect(await readersOf(ROUTES[1])).toEqual({ routing: undefined, late: 'waaiio_held' });
  });

  it('merchant-connected Paystack split: still paid to the merchant by the provider', async () => {
    expect(await readersOf(ROUTES[2])).toEqual({ routing: undefined, late: 'merchant_split' });
  });

  it('direct-split Stripe is no longer recorded as Waaiio-held money', async () => {
    expect(await readersOf(ROUTES[5])).toMatchObject({ routing: 'connect' });
    expect((await readersOf(ROUTES[5])).late).not.toBe('waaiio_held');
  });
});

/** A synthetic platform key, built at run time so it never reads as a real key. */
const PLATFORM_STRIPE_KEY = ['sk', 'platform', 'synthetic'].join('_');

/**
 * Provider verification reads the same identity: both rows must make verifyWithProvider call the
 * provider with the account the checkout was created on. For direct-split Square that is the
 * merchant's token from its payout_accounts row, never the platform's. For Stripe it is the platform
 * account, with no Stripe-Account header, including a 'connect' classification.
 */
describe.each([
  // Stripe creates this checkout on the platform account (no Stripe-Account on create), so it is verified there.
  { name: 'merchant Stripe Connect', route: ROUTES[4], expect: { authorization: `Bearer ${PLATFORM_STRIPE_KEY}`, stripeAccount: null } },
  { name: 'direct-split Square', route: ROUTES[6], expect: { authorization: 'Bearer sq_token_synthetic', stripeAccount: null } },
  { name: 'direct-split Stripe', route: ROUTES[5], expect: { authorization: `Bearer ${PLATFORM_STRIPE_KEY}`, stripeAccount: null } },
  { name: 'Waaiio-owned Stripe', route: ROUTES[1], expect: { authorization: `Bearer ${PLATFORM_STRIPE_KEY}`, stripeAccount: null } },
])('$name: provider verification resolves the same account for both checkouts', ({ route, expect: want }) => {
  const providerCalls: Array<{ url: string; authorization: string | null; stripeAccount: string | null }> = [];

  beforeEach(() => {
    providerCalls.length = 0;
    vi.stubEnv('STRIPE_SECRET_KEY', PLATFORM_STRIPE_KEY);
    vi.stubEnv('SQUARE_ACCESS_TOKEN', 'sq_platform_synthetic');
    // The merchant's Square connection, as the payout account the routing answer names.
    tables.payout_accounts = [{ id: 'payout-3', business_id: BIZ, gateway: 'square', is_active: true, square_access_token: 'sq_token_synthetic' }];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (new URL(url).origin === SUPABASE_URL) return postgrest(input, init);
      const headers = new Headers(init?.headers);
      providerCalls.push({ url, authorization: headers.get('Authorization'), stripeAccount: headers.get('Stripe-Account') });
      const body = url.includes('squareup')
        ? { payment: { id: 'sq-pay-1', status: 'COMPLETED', amount_money: { amount: 4000, currency: 'USD' } } }
        : { id: 'pi_synthetic', status: 'succeeded', amount: 4000, amount_received: 4000, currency: 'usd' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  it('the same provider call and outcome, on the account the checkout was created on', async () => {
    m.gateway.name = route.gateway;
    m.routing = { ...base, ...route.routing };
    m.gateway.initializePayment = async (opts: unknown) => {
      const o = opts as { referenceCode: string; existingPaymentId?: string };
      if (!o.existingPaymentId) {
        tables.payments.push({ id: `00000000-0000-4000-9000-${String(++serial).padStart(12, '0')}`, business_id: BIZ, booking_id: 'booking-1', gateway: route.gateway,
          gateway_reference: `ref-${o.referenceCode}`, status: 'pending', amount: 40, metadata: {} });
      }
      return { url: `https://checkout.example/${o.referenceCode}`, reference: `ref-${o.referenceCode}` };
    };
    const scan = await scanToPay(), shared = await sharedCheckout();
    const { verifyWithProvider } = await import('@/lib/payments/provider-adapters');
    const verify = async (row: Row) => {
      providerCalls.length = 0;
      const outcome = await verifyWithProvider(client() as never, {
        provider: route.gateway as never, gatewayReference: 'pi_synthetic', expectedAmount: 40, expectedCurrency: 'USD',
        paymentMetadata: row.metadata, businessId: BIZ, isNewAuthority: false,
      });
      return { status: outcome.status, calls: providerCalls.map(c => ({ authorization: c.authorization, stripeAccount: c.stripeAccount })) };
    };
    const fromScan = await verify(scan), fromShared = await verify(shared);
    expect(fromScan).toEqual(fromShared);
    expect(fromScan).toEqual({ status: 'verified', calls: [want] });
  });
});
