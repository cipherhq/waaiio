/**
 * #1760 S1, S2, S3, S16c, F1–F3: the Scan to Pay checkout (`app/api/pay-link/pay`) resolves routing with the
 * shared authority, fails closed without it, stores the routing on its own row before the provider call, and
 * hands the same split fields to the REAL Paystack / Stripe adapters as the shared checkout does.
 *
 * The routing authority's answer is synthetic (one per custody route) and provider HTTP is synthetic; the
 * route, the adapters, the split builders and the custody readers are the real code. The completion side
 * (fee row, payout figures, idempotency, cross-business) is proven on real PostgreSQL in
 * `scan-to-pay-fee-settlement-db.test.ts`. S2: the row this route writes for an own-key payment is accepted
 * by the real own-key webhook (`app/api/payments/byo-webhook/[businessId]`) and refused for another
 * business or gateway. All amounts are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
let rows: Row[];
let inserts: Row[];
let provider: 'paystack' | 'stripe';
let routing: Row | null;
let routingCalls: unknown[][];
let transport: ReturnType<typeof vi.fn>;
let initSpy: ReturnType<typeof vi.spyOn> | undefined;
let route: typeof import('@/app/api/pay-link/pay/route');
/** A stand-in merchant key, built at runtime (never a real key). */
const MERCHANT_KEY = ['sk', 'test', 'merchant', 'fixture'].join('_');
const PHONE = '+2348012345678';
vi.setConfig({ testTimeout: 30000, hookTimeout: 60000 });
const BODY = { token: 'synthetic-link', amount: 100, customer_name: 'Guest', customer_phone: PHONE };

const PLATFORM: Row = {
  classification: 'platform', compatible: true, paymentOrigin: 'platform', stripeAccountId: null,
  platformFeeAmount: 0, providerConnectionId: null, payoutAccountId: null, isByo: false,
  connectAccountId: null, subaccountCode: null, byoSecretKey: null, byoPlatformSubaccount: null,
  byoBusinessId: null, squareMerchantId: null, squareAccessToken: null, feeBasis: null,
};
/** One synthetic authority answer per custody route (resolve-stripe-routing.ts). */
const ROUTES: Record<string, Row> = {
  waaiio_owned: { ...PLATFORM },
  paystack_subaccount: { ...PLATFORM, subaccountCode: 'ACCT_merchant', platformFeeAmount: 3, payoutAccountId: 'payout-1' },
  own_paystack_key: { ...PLATFORM, classification: 'byo', paymentOrigin: 'byo', isByo: true, byoSecretKey: MERCHANT_KEY,
    byoPlatformSubaccount: 'ACCT_waaiio', byoBusinessId: 'business', platformFeeAmount: 3, providerConnectionId: 'conn-byo' },
  paystack_connect: { ...PLATFORM, classification: 'connect', paymentOrigin: 'connect', connectAccountId: 'connect-acct-1',
    platformFeeAmount: 3, providerConnectionId: 'conn-connect' },
  direct_split_paystack: { ...PLATFORM, classification: 'direct_split', subaccountCode: 'ACCT_direct', platformFeeAmount: 3, payoutAccountId: 'payout-2' },
  direct_split_stripe: { ...PLATFORM, classification: 'direct_split', stripeAccountId: 'acct_direct', platformFeeAmount: 3, payoutAccountId: 'payout-3' },
};

function database() {
  return {
    from(table: string) {
      let operation: 'read' | 'insert' | 'update' = 'read';
      let values: Row = {};
      const filters: Array<[string, unknown]> = [];
      const execute = async () => {
        if (table === 'payment_links') return { data: operation === 'update' ? null : link(), error: null };
        if (table === 'merchant_tax_settings') return { data: { enabled: false }, error: null };
        if (table !== 'payments') throw new Error('Unexpected table: ' + table);
        if (operation === 'insert') {
          inserts.push(structuredClone(values));
          const row = { ...structuredClone(values), id: 'scan-payment' };
          rows.push(row);
          return { data: structuredClone(row), error: null };
        }
        const matches = rows.filter(row => filters.every(([k, v]) => row[k] === v));
        if (operation === 'update') for (const row of matches) Object.assign(row, values);
        return { data: matches[0] ? structuredClone(matches[0]) : null, error: null };
      };
      const chain: any = {
        select: () => chain,
        eq: (k: string, v: unknown) => { filters.push([k, v]); return chain; },
        insert: (v: Row) => { operation = 'insert'; values = v; return chain; },
        update: (v: Row) => { operation = 'update'; values = v; return chain; },
        single: execute, maybeSingle: execute,
        then: (a: any, b: any) => execute().then(a, b),
      };
      return chain;
    },
    rpc: vi.fn(async () => ({ data: null, error: null })),
  };
}
const link = () => ({
  id: '11111111-1111-4111-8111-111111111111', title: 'Tip jar', amount: null, currency: provider === 'stripe' ? 'USD' : 'NGN',
  uses_count: 0, expires_at: null, max_uses: null, business_id: 'business', is_active: true,
  businesses: { name: 'Shop', country_code: provider === 'stripe' ? 'US' : 'NG', payment_gateway: provider, status: 'active' },
});
const request = (body: Row = BODY) => new NextRequest('http://localhost/api/pay-link/pay', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
/** What the adapter sent to the provider: the Paystack JSON body, or the Stripe form fields. */
const sent = () => {
  const [url, init] = transport.mock.calls[0] as [string, RequestInit];
  const headers = init.headers as Record<string, string>;
  if (url.includes('paystack')) return { url, headers, body: JSON.parse(String(init.body)) as Row };
  return { url, headers, body: Object.fromEntries(new URLSearchParams(String(init.body))) as Row };
};

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'synthetic-paystack-fixture');
  vi.stubEnv('STRIPE_SECRET_KEY', 'synthetic-stripe-fixture');
  provider = 'paystack';
  rows = []; inserts = []; routingCalls = [];
  routing = ROUTES.waaiio_owned;
  vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: database }));
  vi.doMock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null), getRateLimitKey: () => 'synthetic' }));
  vi.doMock('@/lib/logger', () => {
    const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    return { logger: { ...quiet, withContext: () => quiet } };
  });
  vi.doMock('@/lib/observability', () => ({ observeProvider: (_c: unknown, work: () => unknown) => work() }));
  vi.doMock('@/lib/payments/resolve-stripe-routing', () => ({
    resolvePaymentRoutingAuthority: async (...args: unknown[]) => { routingCalls.push(args.slice(1)); return routing ? { ...routing } : null; },
  }));
  vi.doMock('@/lib/payments/gateway-resolver', () => ({
    resolveBusinessGateway: async () => ({ gateway: provider, currency: provider === 'stripe' ? 'USD' : 'NGN' }),
  }));
  const { PaystackGateway } = await import('@/lib/payments/paystack');
  const { StripeGateway } = await import('@/lib/payments/stripe');
  const paystack = new PaystackGateway();
  const stripe = new StripeGateway();
  vi.doMock('@/lib/payments/factory', () => ({
    getPaymentGatewayByName: (name: string) => {
      const gateway = name === 'stripe' ? stripe : paystack;
      initSpy = vi.spyOn(gateway, 'initializePayment');
      return gateway;
    },
  }));
  transport = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => url.includes('paystack')
      ? { status: true, data: { authorization_url: 'https://checkout.example.test/s', reference: 'provider-ref', access_code: 'x' } }
      : { id: 'cs_test_provider', url: 'https://checkout.example.test/s' },
  }));
  vi.stubGlobal('fetch', transport);
  route = await import('@/app/api/pay-link/pay/route');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); initSpy = undefined; });

describe('F1 / S1: fail closed when routing cannot be worked out', () => {
  it('answers today\'s 503 "not available" with no payment row and no provider call', async () => {
    routing = null;
    const res = await route.POST(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Payment is not available for this business. Please contact the business owner.' });
    expect(inserts).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  });
  it('asks the authority for the link\'s business, the gateway used and the sale amount only', async () => {
    const res = await route.POST(request({ ...BODY, business_id: 'attacker-business' }));
    expect(res.status).toBe(200);
    expect(routingCalls).toEqual([['business', 'paystack', 100]]);
  });
});

describe('F2 / F3 / S1 / S2: each custody route reaches the adapter and the row', () => {
  it('Waaiio-owned Paystack: no split fields, no split in the provider body, origin platform', async () => {
    expect((await route.POST(request())).status).toBe(200);
    const opts = initSpy!.mock.calls[0][0] as Row;
    for (const k of ['subaccountCode', 'stripeAccountId', 'byoSecretKey', 'byoPlatformSubaccount', 'connectAccountId', 'platformFeeAmount'])
      expect(opts[k]).toBeUndefined();
    expect(opts.isByo).toBe(false);
    const { body, headers } = sent();
    expect(body.subaccount).toBeUndefined(); expect(body.bearer).toBeUndefined(); expect(body.transaction_charge).toBeUndefined();
    expect(headers['X-Connect-Account']).toBeUndefined();
    expect(inserts[0]).toMatchObject({ business_id: 'business', gateway: 'paystack', metadata: { payment_origin: 'platform', source: 'scan_to_pay' } });
    expect(inserts[0].metadata.provider_split).toBeUndefined();
  });

  it('Waaiio-owned Stripe: no destination and no application fee', async () => {
    provider = 'stripe'; route = await import('@/app/api/pay-link/pay/route');
    expect((await route.POST(request({ ...BODY, customer_phone: undefined }))).status).toBe(200);
    const { body } = sent();
    expect(body['payment_intent_data[transfer_data][destination]']).toBeUndefined();
    expect(body['payment_intent_data[application_fee_amount]']).toBeUndefined();
    expect(inserts[0]).toMatchObject({ gateway: 'stripe', metadata: { payment_origin: 'platform' } });
  });

  it('Paystack split on Waaiio\'s account: subaccount, the shop bears the fee, split marker stored', async () => {
    routing = ROUTES.paystack_subaccount;
    expect((await route.POST(request())).status).toBe(200);
    expect(initSpy!.mock.calls[0][0]).toMatchObject({ subaccountCode: 'ACCT_merchant', platformFeeAmount: 3, isByo: false });
    expect(sent().body).toMatchObject({ subaccount: 'ACCT_merchant', bearer: 'subaccount', transaction_charge: 300 });
    expect(inserts[0].metadata).toMatchObject({ payment_origin: 'platform', provider_split: 'paystack_subaccount', provider_connection_id: 'payout-1' });
  });

  it('own Paystack key: the shop\'s key, Waaiio\'s subaccount, the shop (main account) bears the fee, byo stored', async () => {
    routing = ROUTES.own_paystack_key;
    expect((await route.POST(request())).status).toBe(200);
    expect(initSpy!.mock.calls[0][0]).toMatchObject({ isByo: true, byoSecretKey: MERCHANT_KEY, byoPlatformSubaccount: 'ACCT_waaiio', byoBusinessId: 'business', platformFeeAmount: 3 });
    const { body, headers } = sent();
    expect(headers.Authorization).toBe(`Bearer ${MERCHANT_KEY}`);
    expect(body).toMatchObject({ subaccount: 'ACCT_waaiio', bearer: 'account', transaction_charge: 9700 });
    expect(inserts[0].metadata).toMatchObject({ payment_origin: 'byo', byo: true, byo_business_id: 'business', provider_connection_id: 'conn-byo' });
    expect(inserts[0].metadata.provider_split).toBeUndefined();
  });

  it('Paystack Connect: the Connect header, connect stored (uncertified known limit: no fee bearer asserted)', async () => {
    routing = ROUTES.paystack_connect;
    expect((await route.POST(request())).status).toBe(200);
    expect(initSpy!.mock.calls[0][0]).toMatchObject({ connectAccountId: 'connect-acct-1' });
    expect(sent().headers['X-Connect-Account']).toBe('connect-acct-1');
    expect(inserts[0].metadata).toMatchObject({ payment_origin: 'connect', connect: true, connect_account_id: 'connect-acct-1' });
  });

  it('direct_split with a Paystack payout account: subaccount and fee sent', async () => {
    routing = ROUTES.direct_split_paystack;
    expect((await route.POST(request())).status).toBe(200);
    expect(sent().body).toMatchObject({ subaccount: 'ACCT_direct', bearer: 'subaccount', transaction_charge: 300 });
    expect(inserts[0].metadata).toMatchObject({ payment_origin: 'platform', provider_split: 'paystack_subaccount' });
  });

  it('direct_split with a Stripe payout account: destination charge and application fee sent', async () => {
    provider = 'stripe'; routing = ROUTES.direct_split_stripe; route = await import('@/app/api/pay-link/pay/route');
    expect((await route.POST(request({ ...BODY, customer_phone: undefined }))).status).toBe(200);
    expect(initSpy!.mock.calls[0][0]).toMatchObject({ stripeAccountId: 'acct_direct', platformFeeAmount: 3 });
    expect(sent().body).toMatchObject({ 'payment_intent_data[transfer_data][destination]': 'acct_direct', 'payment_intent_data[application_fee_amount]': '300' });
  });

  it.each(Object.keys(ROUTES).filter(r => r !== 'direct_split_stripe'))('%s: the custody readers read the stored row back correctly', async name => {
    routing = ROUTES[name];
    await route.POST(request());
    const { derivePaymentRouting } = await import('@/lib/payments/payment-routing');
    const { isPaystackProviderSplit } = await import('@/lib/payments/provider-split');
    const row = inserts[0];
    // undefined = platform (process-success then writes is_direct_transfer from the split marker alone).
    const expected = name === 'own_paystack_key' ? 'byo' : name === 'paystack_connect' ? 'connect' : undefined;
    expect(derivePaymentRouting(row as never)).toBe(expected);
    expect(isPaystackProviderSplit(row as never)).toBe(name === 'paystack_subaccount' || name === 'direct_split_paystack');
    expect(row.gateway).toBe('paystack');
  });
});

describe('S3 / S9: the row stays v0 and the pass-on line is untouched', () => {
  it('sets no fee_policy_version, config_version_id, transaction_category or v1 basis', async () => {
    await route.POST(request());
    for (const k of ['fee_policy_version', 'config_version_id', 'transaction_category', 'fee_basis', 'payment_authority_version'])
      expect(inserts[0][k]).toBeUndefined();
    expect(inserts[0].amount).toBe(100);
  });
});

describe('S16c: the typed email is stored for the receipt; the placeholder never is', () => {
  it('stores the trimmed typed email in metadata.customer_email', async () => {
    await route.POST(request({ ...BODY, customer_email: '  payer@example.test ' }));
    expect(inserts[0].metadata.customer_email).toBe('payer@example.test');
  });
  it('stores no email when none was typed, while the provider gets its placeholder', async () => {
    await route.POST(request({ ...BODY, customer_email: '   ' }));
    expect(inserts[0].metadata).not.toHaveProperty('customer_email');
    await route.POST(request());
    expect(inserts[1].metadata).not.toHaveProperty('customer_email');
    expect(String((initSpy!.mock.lastCall![0] as Row).userEmail)).toMatch(/@pay\.waaiio\.com$/);
  });
});

describe('S2: the own-key webhook accepts this route\'s own-key row, and only for its business and gateway', () => {
  const WEBHOOK_KEY = ['sk', 'test', 'byo', 'webhook', 'fixture'].join('_');

  /** The row the checkout wrote for an own-key payment, then the real own-key webhook handler over it. */
  async function ownKeyRowAndWebhook() {
    routing = ROUTES.own_paystack_key;
    expect((await route.POST(request())).status).toBe(200);
    const row = { ...structuredClone(rows[0]), id: 'scan-payment' } as Row;
    expect(row.metadata).toMatchObject({ payment_origin: 'byo', byo: true, byo_business_id: 'business' });

    vi.resetModules();
    const success = vi.fn(async () => 'finalized');
    const stored: Row[] = [row];
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => ({
        from(table: string) {
          const filters: Array<[string, unknown]> = [];
          const answer = async () => {
            if (table === 'business_payment_credentials') return { data: { secret_key: WEBHOOK_KEY, gateway: 'paystack', webhook_secret_hash: null }, error: null };
            if (table === 'payments') return { data: stored.find(r => filters.every(([k, v]) => r[k] === v)) ?? null, error: null };
            return { data: null, error: null };
          };
          const chain: any = {
            select: () => chain, in: () => chain, is: () => chain,
            eq: (k: string, v: unknown) => { filters.push([k, v]); return chain; },
            maybeSingle: answer, single: answer,
            upsert: async () => ({ data: null, error: null }),
          };
          return chain;
        },
      }),
    }));
    vi.doMock('@/lib/encryption', () => ({ decryptToken: (v: string) => v }));
    vi.doMock('@/lib/payments/webhook-handler', () => ({ processPaystackChargeSuccess: success, processPaystackChargeFailed: vi.fn() }));
    vi.doMock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
    const verify = vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ data: { status: 'success', amount: Math.round(Number(row.amount) * 100), currency: row.currency, reference: row.gateway_reference } }),
    }));
    vi.stubGlobal('fetch', verify);
    const webhook = await import('@/app/api/payments/byo-webhook/[businessId]/route');
    const { createHmac } = await import('node:crypto');
    const call = (businessId: string) => {
      const body = JSON.stringify({ event: 'charge.success', data: { reference: row.gateway_reference, amount: 10000, currency: row.currency } });
      return webhook.POST(new NextRequest(`http://localhost/api/payments/byo-webhook/${businessId}`, {
        method: 'POST', body,
        headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', WEBHOOK_KEY).update(body).digest('hex') },
      }), { params: Promise.resolve({ businessId }) });
    };
    return { row, success, verify, call };
  }

  it('accepts it for its own business on Paystack: verified with the merchant key and processed', async () => {
    const { success, verify, call } = await ownKeyRowAndWebhook();
    expect((await call('business')).status).toBe(200);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledTimes(1);
  });

  it('refuses it for another business (the same signed event sent to another shop\'s webhook)', async () => {
    const { success, verify, call } = await ownKeyRowAndWebhook();
    expect((await call('other-business')).status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it.each([
    ['names another business', (r: Row) => { r.metadata.byo_business_id = 'other-business'; }],
    ['was made on another gateway', (r: Row) => { r.gateway = 'flutterwave'; }],
  ])('refuses it when the row %s', async (_label, change) => {
    const { row, success, verify, call } = await ownKeyRowAndWebhook();
    change(row);
    expect((await call('business')).status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });
});
