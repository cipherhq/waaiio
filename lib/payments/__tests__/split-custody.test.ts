/**
 * A payment Paystack split to the merchant is never also owed by Waaiio
 * (custody route A, Owner 2026-11-30), and a payment Waaiio really holds stays owed.
 *
 * Real initializePayment, credential classifier, routing, PaystackGateway,
 * chargeSavedCard, processSuccessfulPayment / recordPlatformFee and the payout
 * formula. Only the database, provider HTTP and gateway/platform settings are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';

// The first test imports the checkout code cold; under parallel load that can pass 5 s.
vi.setConfig({ testTimeout: 30_000 });
type Row = Record<string, any>;
const quiet = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn(), withContext: () => quiet } as any;

interface World {
  credential: Row | null;
  business: Row;
  payout: Row | null;
  feePolicy: boolean;
  payments: Row[];
  fees: Row[];
  updates: Row[];
}
let w: World;

function matches(row: Row, filters: Array<[string, unknown]>) {
  return filters.every(([k, v]) => !(k in row) || row[k] === v);
}

/** Small in-memory store: payments really persist and merge the way the code writes them. */
function db() {
  const from = (table: string) => {
    let op = 'select'; let payload: any; const filters: Array<[string, unknown]> = [];
    const run = (terminal: string) => {
      if (table === 'payments') {
        if (op === 'insert') {
          const row = { id: payload.id ?? crypto.randomUUID(), ...payload };
          w.payments.push(row);
          return { data: terminal === 'list' ? [row] : row, error: null };
        }
        const rows = w.payments.filter(r => matches(r, filters));
        if (op === 'update') { rows.forEach(r => Object.assign(r, payload)); w.updates.push(payload); }
        const out = rows.map(r => ({ tax_allocation: null, tax_fee_basis: null, ...r }));
        return { data: terminal === 'list' ? out : out[0] ?? null, error: null };
      }
      if (table === 'platform_fees' && op === 'insert') {
        if (w.fees.some(f => f.payment_id === payload.payment_id)) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_platform_fees_payment_unique"' } };
        w.fees.push(payload);
        return { data: null, error: null };
      }
      if (table === 'business_payment_credentials') return { data: w.credential, error: null };
      if (table === 'businesses') return { data: w.business, error: null };
      if (table === 'payout_accounts') return { data: w.payout, error: null };
      if (table === 'platform_config_versions') return { data: { id: 'cfg', config_snapshot: { fee_policy_enabled: w.feePolicy, pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 } } } }, error: null };
      if (table === 'campaigns') return { data: { business_id: 'biz', campaign_id: 'c' }, error: null };
      if (['orders', 'bookings', 'invoices', 'reservations'].includes(table)) return { data: { id: 'e', business_id: 'biz', status: 'confirmed', deposit_status: 'paid', payment_id: null, metadata: {} }, error: null };
      return { data: null, error: null };
    };
    const q: any = {};
    for (const m of ['select', 'neq', 'not', 'in', 'is', 'like', 'order', 'limit', 'lte', 'gte', 'lt', 'gt', 'or', 'contains']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { filters.push([k, v]); return q; };
    q.insert = (p: any) => { op = 'insert'; payload = p; return q; };
    q.update = (p: any) => { op = 'update'; payload = p; return q; };
    q.upsert = q.insert;
    q.single = async () => run('single');
    q.maybeSingle = async () => run('single');
    q.then = (res: any, rej: any) => Promise.resolve(run('list')).then(res, rej);
    return q;
  };
  const rpc = async (name: string, args?: Record<string, unknown>) => {
    if (name === 'svc_dva_admit_order_payment_dispatch') {
      const payment = w.payments.find(row => row.id === args?.p_payment_id);
      if (args?.p_payment_id && (!payment || payment.provider_init_state !== 'pre_dispatch')) return {data:{status:'blocked'},error:null};
      if (payment) payment.provider_init_state = 'dispatched';
      return {data:{status:'authorized'},error:null};
    }
    if (name === 'reserve_merchant_tax_payment_980') return { data: { taxable: false }, error: null };
    if (name === 'ensure_campaign_donation_intent_for_payment') return { data: { created: true, donation_id: 'd' }, error: null };
    if (name.startsWith('apply_')) return { data: { applied: true, is_legacy: false, amount: 10000 }, error: null };
    return { data: { confirmed: true, applied: true, success: true, finalized: true }, error: null };
  };
  return { from, rpc } as any;
}

let sent: Row[];
let reserveTax: (db: unknown, payload: Row) => Promise<unknown>;
const CONNECTED = { id: 'cred', gateway: 'paystack', secret_key: null, platform_subaccount_code: 'ACCT_shop', connect_account_id: 'ACCT_shop' };

beforeEach(() => {
  vi.resetModules();
  process.env.PAYSTACK_SECRET_KEY = 'fake-platform-key';
  process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64);
  process.env.NEXT_PUBLIC_APP_URL = 'https://www.waaiio.com';
  w = { credential: CONNECTED, business: { payout_mode: 'platform_managed', subscription_tier: 'free', trial_ends_at: null, custom_fee_percentage: null, custom_fee_flat: null, reseller_id: null, payment_channels: null, country_code: 'NG' }, payout: null, feePolicy: false, payments: [], fees: [], updates: [] };
  sent = [];
  reserveTax = async () => null;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')); sent.push(body);
    return { ok: true, status: 200, json: async () => ({ status: true, data: { status: 'success', authorization_url: 'https://checkout.paystack.com/x', reference: body.reference, access_code: 'ac' } }) } as any;
  }));
  vi.doMock('@/lib/logger', () => ({ logger: quiet }));
  vi.doMock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
  vi.doMock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
  vi.doMock('@/lib/getPlatformFees', () => ({ getPlatformFees: async (amount: number) => ({ feePercentage: 3, feeFlat: 0, feeTotal: amount * 0.03 }) }));
  vi.doMock('@/lib/payments/tax-authority', () => ({
    reserveTaxPayment: (db: unknown, payload: Row) => reserveTax(db, payload), openTaxCheckout: async () => null, confirmTaxPaymentFailure: async () => true,
    validatePinnedTaxFee: () => null,
  }));
  vi.doMock('@/lib/payments/gateway-resolver', () => ({
    resolveBusinessGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }),
    resolveCountryGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }),
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function checkout(entity: Row = { bookingId: 'b1' }, extra: Row = {}) {
  const { initializePayment } = await import('@/lib/bot/flows/shared/payment');
  return initializePayment(db(), {
    userId: 'u1', amount: 10000, referenceCode: 'REF-1', businessName: 'Shop', phone: '+2348012345678', businessId: 'biz',
    transactionCategory: 'scheduling', ...entity, ...extra,
  } as never);
}

/** The fee row the real recorder writes for the stored payment, then what Waaiio would owe. */
async function settle(payment: Row, times = 1) {
  const { recordPlatformFee } = await import('@/lib/payments/process-success');
  const { isPaystackProviderSplit } = await import('@/lib/payments/provider-split');
  if (!w.payments.some(p => p.id === payment.id)) w.payments.push({ ...payment, business_id: 'biz', amount: 10000, currency: 'NGN' });
  for (let i = 0; i < times; i++) {
    await recordPlatformFee(db(), {
      businessId: 'biz', paymentId: payment.id, paymentAmount: 10000, gatewayFee: 250, paymentRouting: 'platform',
      providerSplit: isPaystackProviderSplit(payment),
      feePolicyVersion: payment.fee_policy_version, configVersionId: payment.config_version_id,
      transactionCategory: payment.transaction_category, feeBasis: payment.fee_basis,
    });
  }
  return owed();
}
async function owed() {
  const { computePlatformHeldTotals } = await import('@/lib/payments/payable-fees');
  return computePlatformHeldTotals(w.fees.map(f => ({ ...f, currency: 'NGN' })) as never, 'NGN').netAvailable;
}

describe('checkout that Paystack splits to a bank-connected merchant', () => {
  it.each([[false, 'v0'], [true, 'v1']])('is sent with the subaccount, marked, recorded merchant-held and never owed (fee policy %s, %s)', async (feePolicy) => {
    w.feePolicy = feePolicy;
    expect((await checkout())?.url).toBeTruthy();
    expect(sent[0]).toMatchObject({ subaccount: 'ACCT_shop', transaction_charge: 30000, bearer: 'subaccount' });
    expect(w.payments[0].metadata).toMatchObject({ provider_split: 'paystack_subaccount', payment_origin: 'platform' });
    if (feePolicy) expect(w.payments[0].fee_basis.payment_routing).toBe('platform');
    expect(await settle(w.payments[0], 2)).toBe(0); // webhook + "I've Paid": still one row
    expect(w.fees).toHaveLength(1);
    expect(w.fees[0]).toMatchObject({ is_direct_transfer: true, fee_total: 300, gateway_fee: 250 });
  });

  it('v1: the mark is stored before Paystack is called, so a crash after dispatch keeps it', async () => {
    w.feePolicy = true;
    vi.stubGlobal('fetch', vi.fn(async () => {
      expect(w.payments[0].metadata.provider_split).toBe('paystack_subaccount');
      throw new Error('connection lost');
    }));
    expect(await checkout()).toBeNull();
    expect(w.payments[0].provider_init_state).toBe('dispatched');
    expect(await settle(w.payments[0])).toBe(0);
  });

  it('fee-policy-off campaign donations are marked before Paystack is called, and after', async () => {
    const seen: unknown[] = [];
    const reply = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { seen.push(w.payments[0]?.metadata.provider_split); return reply(url, init); }));
    const result = await checkout({ campaignId: 'c1' }, { campaignAttemptKey: '7b0f1c52-9d5e-4b7e-8f6a-2c1d3e4f5a6b', confirmationOrigin: 'web', transactionCategory: 'giving' });
    expect(result?.url).toBeTruthy();
    expect(seen).toEqual(['paystack_subaccount']);
    expect(w.payments[0].metadata.provider_split).toBe('paystack_subaccount');
  });

  it.each([[false], [true]])('taxed checkout carries the mark into the tax reservation (fee policy %s)', async (feePolicy) => {
    w.feePolicy = feePolicy;
    const reserve = vi.fn(async (_db: unknown, payload: Row) => {
      const payment = { id: 'tax-1', ...payload, provider_init_state: 'pre_dispatch' }; w.payments.push(payment);
      return { payment, fee: { feeTotal: 300, totalMinor: 30000 }, reused: false };
    });
    reserveTax = reserve;
    expect((await checkout({ orderId: 'o1' }))?.url).toBeTruthy();
    expect(reserve.mock.calls[0][1].metadata.provider_split).toBe('paystack_subaccount');
    expect(w.payments[0].metadata.provider_split).toBe('paystack_subaccount');
  });

  it('disconnecting between checkout and payment does not make it owed', async () => {
    await checkout();
    w.credential = null;
    expect(await settle(w.payments[0])).toBe(0);
  });

  it('connecting between checkout and payment does not hide money Waaiio holds', async () => {
    w.credential = null;
    await checkout();
    w.credential = CONNECTED;
    expect(await settle(w.payments[0])).toBe(9450);
  });

  it('a checkout opened before this release is still recognised from its stored subaccount', async () => {
    expect(await settle({ id: 'old', gateway: 'paystack', metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_shop' } })).toBe(0);
  });
});

describe('money Waaiio really holds stays owed', () => {
  it.each([[false], [true]])('no connection (fee policy %s): no split, no mark, owed', async (feePolicy) => {
    w.credential = null; w.feePolicy = feePolicy;
    await checkout();
    expect(sent[0].subaccount).toBeUndefined();
    expect(w.payments[0].metadata.provider_split).toBeUndefined();
    expect(await settle(w.payments[0])).toBe(9450);
  });

  it.each([
    ['Stripe with a subaccount value', { gateway: 'stripe', metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_x', provider_split: 'paystack_subaccount' } }],
    ['Flutterwave', { gateway: 'flutterwave', metadata: { payment_origin: 'platform', provider_account_id: 'RS_1' } }],
    ['pay-link', { gateway: 'paystack', metadata: { payment_origin: 'platform' } }],
    ['Paystack with a non-subaccount id', { gateway: 'paystack', metadata: { payment_origin: 'platform', provider_account_id: 'acct_stripe' } }],
    ['unknown mark', { gateway: 'paystack', metadata: { provider_split: true } }],
    ['no metadata', { gateway: 'paystack', metadata: null }],
  ])('%s is not treated as split', async (_name, payment) => {
    expect(await settle({ id: 'p', ...payment })).toBe(9450);
  });

  it('own-key and Connect charges are never marked', async () => {
    const { paystackSplitMarker, isPaystackProviderSplit } = await import('@/lib/payments/provider-split');
    expect(paystackSplitMarker({ gateway: 'paystack', subaccountCode: 'ACCT_w', isByo: true })).toEqual({});
    expect(paystackSplitMarker({ gateway: 'paystack', subaccountCode: 'ACCT_w', connectAccountId: 'C' })).toEqual({});
    expect(paystackSplitMarker({ gateway: 'stripe', subaccountCode: 'ACCT_w' })).toEqual({});
    expect(isPaystackProviderSplit({ gateway: 'paystack', metadata: { payment_origin: 'byo', provider_account_id: 'ACCT_w' } })).toBe(false);
  });

  it('a merchant with both kinds is owed only the held payment', async () => {
    await checkout();
    await settle(w.payments[0]);
    expect(await settle({ id: 'held', gateway: 'paystack', metadata: { payment_origin: 'platform' } })).toBe(9450);
  });
});

describe('direct_split merchants are unchanged', () => {
  it('no fee row is written, marked or not', async () => {
    w.credential = null;
    w.business = { ...w.business, payout_mode: 'direct_split' };
    w.payout = { id: 'pa', subaccount_code: 'ACCT_shop', gateway: 'paystack' };
    await checkout();
    expect(w.payments[0].metadata.provider_split).toBe('paystack_subaccount');
    await settle(w.payments[0]);
    expect(w.fees).toEqual([]);
  });

  it('a split charge whose merchant later leaves direct_split is not owed', async () => {
    w.credential = null;
    w.business = { ...w.business, payout_mode: 'direct_split' };
    w.payout = { id: 'pa', subaccount_code: 'ACCT_shop', gateway: 'paystack' };
    await checkout();
    w.business = { ...w.business, payout_mode: 'platform_managed' };
    expect(await settle(w.payments[0])).toBe(0);
  });
});

describe('direct_split with a reseller', () => {
  it('no fee row and no commission', async () => {
    w.credential = null;
    w.business = { ...w.business, payout_mode: 'direct_split', reseller_id: 'r1' };
    w.payout = { id: 'pa', subaccount_code: 'ACCT_shop', gateway: 'paystack' };
    for (const feePolicy of [false, true]) {
      w.feePolicy = feePolicy; w.payments = [];
      await checkout();
      await settle(w.payments[0]);
    }
    expect(w.fees).toEqual([]);
  });
});

describe('nothing replaces payment metadata without the mark', () => {
  it('every in-place write of a literal metadata object on a payment spreads the old one, or is listed here', () => {
    // Source check only. Behaviour of the checkout writes is tested above.
    const listed = ['lib/bot/flows/shared/payment.ts']; // rebuilds the object and re-adds the mark
    const root = process.cwd();
    const files = ['lib', 'app'].flatMap(dir => (readdirSync(`${root}/${dir}`, { recursive: true }) as string[])
      .filter(f => /\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f)).map(f => `${dir}/${f}`));
    const found = new Set<string>();
    for (const file of files) {
      const text = readFileSync(`${root}/${file}`, 'utf8');
      for (const m of text.matchAll(/from\('payments'\)\s*\.update\(\{/g)) {
        const statement = text.slice(m.index!, text.indexOf(';', m.index!));
        const literal = statement.match(/metadata:\s*\{(?!\s*\.\.\.)/);
        if (literal) found.add(file);
      }
    }
    expect(files.length).toBeGreaterThan(500);
    expect([...found].sort()).toEqual(listed);
  });
});

describe('saved cards', () => {
  const savedMethod = { id: 'sm', gateway: 'paystack', authorization_code: 'AUTH_x', customer_code: null, authorization_email: 'a@b.test', stripe_payment_method_id: null, stripe_customer_id: null, card_last4: '4242', card_brand: 'visa' };
  async function charge(extra: Row = {}) {
    const { chargeSavedCard } = await import('@/lib/payments/charge-saved');
    return chargeSavedCard(db(), { savedMethod, amount: 10000, currency: 'NGN', email: 'a@b.test', reference: 'REF-SC', businessId: 'biz', bookingId: 'b1', ...extra } as never);
  }
  it.each([[undefined, false], ['scheduling', true]])('split charge is marked (category %s, fee policy %s)', async (transactionCategory, feePolicy) => {
    w.feePolicy = feePolicy as boolean; w.credential = null;
    w.business = { ...w.business, payout_mode: 'direct_split' };
    w.payout = { subaccount_code: 'ACCT_shop' };
    await charge({ transactionCategory });
    expect(sent[0].subaccount).toBe('ACCT_shop');
    expect(w.payments[0].metadata.provider_split).toBe('paystack_subaccount');
  });
  it('unsplit charge at a bank-connected merchant is not marked and stays owed', async () => {
    await charge();
    expect(sent[0].subaccount).toBeUndefined();
    expect(w.payments[0].metadata.provider_split).toBeUndefined();
    expect(await settle(w.payments[0])).toBe(9450);
  });
});

describe('every finalization path passes the stored proof (real processSuccessfulPayment)', () => {
  it.each([
    ['booking', { booking_id: 'b1' }], ['order', { order_id: 'o1' }], ['invoice', { invoice_id: 'i1' }],
    ['campaign', { campaign_id: 'c1' }], ['reservation', { reservation_id: 'r1' }],
  ])('%s', async (_name, entity) => {
    const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
    const base = { id: 'p1', amount: 10000, booking_id: null, invoice_id: null, campaign_id: null, gateway: 'paystack', gateway_fee: 250, business_id: 'biz' };
    for (const [id, split] of [['p1', true], ['p2', false]] as const) {
      const payment = { ...base, ...entity, id, metadata: { payment_origin: 'platform', ...(split && { provider_split: 'paystack_subaccount' }) } };
      w.payments.push({ ...payment, currency: 'NGN', status: 'success' });
      await processSuccessfulPayment(db(), payment as never);
    }
    expect(w.fees.map(f => [f.payment_id, f.is_direct_transfer])).toEqual([['p1', true], ['p2', false]]);
  });
});
