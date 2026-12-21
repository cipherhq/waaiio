/**
 * Paystack "Pay with Transfer" (channel 'bank_transfer') finalizes like a card payment
 * on both custody routes (Owner 2026-12-09 lane):
 *  - shared split (route A, merchant subaccount on Waaiio's account),
 *  - own Paystack keys / BYO (route A, merchant's own account),
 *  - Waaiio-held (route B), as the contrast.
 *
 * Real processPaystackChargeSuccess -> reconcilePayment -> authorizeAndFinalize ->
 * processSuccessfulPayment -> recordPlatformFee, and the real Paystack verify adapter.
 * Storage, provider HTTP and the customer confirmation sender are synthetic
 * (fixture shape copied from verified-fee-persistence-762.test.ts).
 *
 * These pin behaviour that already works at ebd64a62b; they are regression guards,
 * not failing-first tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { reconcilePayment } from '../reconcile';
import { processPaystackChargeSuccess } from '../webhook-handler';
import { observePaystackMethod, persistPaystackMethod } from '../paystack-payment-method';
import { normalizePaystackChannel } from '../payment-channels';

const boundary = vi.hoisted(() => ({ confirm: vi.fn(), terminalize: vi.fn(), fetch: vi.fn(), managedVerify: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) } }));
vi.mock('../send-confirmation', () => ({ sendProactiveConfirmation: boundary.confirm }));
vi.mock('../session-terminalization', () => ({ terminalizeOriginatingSession: boundary.terminalize }));
vi.mock('@/lib/posthog/server', () => ({ getServerPostHog: () => null }));
vi.mock('@/lib/fraud/detect', () => ({ checkPaymentFraud: vi.fn() }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));
vi.mock('@/lib/encryption', () => ({ decryptToken: (s: string) => s }));
vi.mock('@/lib/shop/web-bank-card', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/shop/web-bank-card')>(),
  verifyManagedCard: boundary.managedVerify,
}));

type Row = Record<string, any>;
type Route = 'shared_split' | 'byo' | 'held';
const PLATFORM_KEY = 'platform_key_fixture';
const BYO_KEY = 'byo_key_fixture';

const ROUTES: Record<Route, { metadata: Row; routing: string; directTransfer: boolean; key: string }> = {
  shared_split: {
    metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_shop', provider_split: 'paystack_subaccount' },
    routing: 'platform', directTransfer: true, key: PLATFORM_KEY,
  },
  byo: {
    metadata: { payment_origin: 'byo', byo: true, byo_business_id: 'biz-pwt', provider_connection_id: 'cred-pwt' },
    routing: 'byo', directTransfer: true, key: BYO_KEY,
  },
  held: { metadata: { payment_origin: 'platform' }, routing: 'platform', directTransfer: false, key: PLATFORM_KEY },
};

function fixture(route: Route, webOrder = false) {
  const payment: Row = {
    id: 'payment-pwt', amount: 5000, currency: 'NGN', gateway: 'paystack', gateway_reference: 'REF-PWT',
    status: 'pending', business_id: 'biz-pwt', booking_id: webOrder ? null : 'booking-pwt', invoice_id: null, campaign_id: null,
    reservation_id: null, order_id: webOrder ? 'order-pwt' : null, metadata: { ...ROUTES[route].metadata }, gateway_fee: 0,
    payment_method: null, confirmation_terminal_reason: null,
    payment_authority_version: 1, fee_policy_version: 1, config_version_id: 'config-pwt', transaction_category: 'appointment',
    fee_basis: { payment_routing: ROUTES[route].routing, tier: 'free', is_in_trial: false, custom_fee_percentage: null, custom_fee_flat: null },
    finalization_completed_at: null, finalization_processing_at: null, finalization_claim_token: null,
    gateway_fee_contract_version: 1, verified_gateway_fee: null, gateway_fee_claim_snapshot: null, gateway_fee_claim_sealed_at: null,
  };
  const tables: Record<string, Row[]> = {
    payments: [payment],
    bookings: [{ id: 'booking-pwt', business_id: 'biz-pwt', status: 'pending', deposit_status: 'pending', payment_id: null, flow_type: 'appointment', guest_phone: null }],
    orders: webOrder ? [{ id: 'order-pwt', business_id: 'biz-pwt', status: 'pending', total_amount: 5000, referral_id: null, payment_id: null }] : [],
    businesses: [{ id: 'biz-pwt', payout_mode: 'platform_managed', subscription_tier: 'free', reseller_id: null }],
    platform_config_versions: [{ id: 'config-pwt', config_snapshot: { pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 } } } }],
    business_payment_credentials: [{ id: 'cred-pwt', business_id: 'biz-pwt', secret_key: BYO_KEY, gateway: 'paystack' }],
    platform_fees: [],
  };
  const hooks: { methodWriteFailure: boolean; beforeMethodUpdate?: () => void; methodWrites: number; orderStage1Calls: number } = {
    methodWriteFailure: false, methodWrites: 0, orderStage1Calls: 0,
  };
  let token = 0;
  function from(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let operation = 'select'; let values: Row = {}; let one = false;
    const run = async () => {
      if (table === 'payments' && operation === 'update' && 'payment_method' in values) {
        hooks.methodWrites++;
        hooks.beforeMethodUpdate?.();
        hooks.beforeMethodUpdate = undefined;
        if (hooks.methodWriteFailure) return { data: null, error: { code: 'fixture_failure' } };
      }
      const rows = (tables[table] || []).filter(row => filters.every(filter => filter(row)));
      if (operation === 'update') rows.forEach(row => Object.assign(row, values));
      if (operation === 'insert') {
        if (table === 'platform_fees' && tables.platform_fees.some(row => row.payment_id === values.payment_id)) {
          return { data: null, error: { message: 'duplicate key value violates unique constraint "idx_platform_fees_payment_unique"', code: '23505' } };
        }
        (tables[table] ||= []).push({ ...values });
        return { data: null, error: null };
      }
      return { data: one ? (rows[0] ? structuredClone(rows[0]) : null) : structuredClone(rows), error: null };
    };
    const chain: any = {
      select: () => chain,
      eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return chain; },
      is: (key: string, value: unknown) => { filters.push(row => row[key] === value || (value === null && row[key] === undefined)); return chain; },
      in: (key: string, list: unknown[]) => { filters.push(row => list.includes(row[key])); return chain; },
      update: (data: Row) => { operation = 'update'; values = data; return chain; },
      insert: (data: Row) => { operation = 'insert'; values = data; return chain; },
      single: () => { one = true; return run(); },
      maybeSingle: () => { one = true; return run(); },
      then: (resolve: (v: unknown) => unknown, reject: (r: unknown) => unknown) => run().then(resolve, reject),
    };
    return chain;
  }
  async function rpc(name: string, args: Row) {
    const result = (data: Row) => ({ data, error: null });
    if (name === 'svc_record_order_payment_stage1') {
      hooks.orderStage1Calls++;
      expect(args.p_payment_id).toBe(payment.id);
      payment.status = 'success';
      return result({ outcome: 'paid' });
    }
    if (name === 'apply_order_stock_once') {
      tables.orders[0].status = 'confirmed';
      tables.orders[0].payment_id = payment.id;
      return result({ applied: true });
    }
    if (name.startsWith('claim_payment_finalization')) {
      if (payment.finalization_completed_at) return result({ claimed: false, already_completed: true, reason: 'already_finalized' });
      if (payment.finalization_processing_at) return result({ claimed: false, reason: 'already_processing' });
      if (!payment.gateway_fee_claim_sealed_at) {
        if (name === 'claim_payment_finalization_with_verified_fee' && args.p_fee_supplied) {
          payment.gateway_fee = args.p_gateway_fee; payment.verified_gateway_fee = args.p_gateway_fee;
        }
        payment.gateway_fee_claim_snapshot = payment.gateway_fee; payment.gateway_fee_claim_sealed_at = new Date().toISOString();
      }
      payment.finalization_claim_token = 'claim-' + (++token); payment.finalization_processing_at = new Date().toISOString();
      return result({ claimed: true, claim_token: payment.finalization_claim_token, payment_id: payment.id, amount: payment.amount,
        booking_id: payment.booking_id, invoice_id: null, campaign_id: null, reservation_id: null, order_id: payment.order_id, gateway_fee: payment.gateway_fee });
    }
    if (name === 'release_payment_finalization') {
      payment.finalization_claim_token = null; payment.finalization_processing_at = null; return result({ released: true });
    }
    if (name === 'complete_payment_finalization') {
      payment.finalization_completed_at = new Date().toISOString(); payment.finalization_claim_token = null; payment.finalization_processing_at = null;
      return result({ completed: true });
    }
    if (['apply_payment_spend_once', 'apply_customer_spend_once', 'apply_order_stock_once'].includes(name)) return result({ applied: true });
    if (name === 'finalize_promo_reservation') return result({ reason: 'no_reservation' });
    throw new Error('Unimplemented fixture RPC: ' + name);
  }
  return { sb: { from, rpc } as unknown as SupabaseClient, payment, tables, hooks };
}

/** A Paystack Pay with Transfer transaction: no card authorization, channel 'bank_transfer'. */
const transferCharge = { id: 77, amount: 500000, currency: 'NGN', fees: 5000, channel: 'bank_transfer', status: 'success', reference: 'REF-PWT' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', boundary.fetch);
  process.env.PAYSTACK_SECRET_KEY = PLATFORM_KEY;
  boundary.confirm.mockResolvedValue({ status: 'completed' });
  boundary.terminalize.mockResolvedValue({ status: 'no_origin' });
  boundary.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: true, data: transferCharge }) });
});

describe.each(['shared_split', 'byo', 'held'] as const)('Pay with Transfer on the %s route', route => {
  it('webhook charge.success: finalized, payment_method bank_transfer, one fee row on the right custody, customer confirmed', async () => {
    const f = fixture(route);

    const outcome = await processPaystackChargeSuccess(transferCharge, 'REF-PWT', f.sb, { paymentId: f.payment.id, businessId: 'biz-pwt' });

    expect(outcome).toBe('finalized');
    expect(f.payment.status).toBe('success');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.payment.card_last_four).toBeNull();
    expect(f.tables.bookings[0]).toMatchObject({ payment_id: f.payment.id });
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(f.tables.platform_fees[0]).toMatchObject({
      payment_id: f.payment.id, fee_total: 150, gateway_fee: 50, is_direct_transfer: ROUTES[route].directTransfer,
    });
    expect(boundary.confirm).toHaveBeenCalledTimes(1);
    expect(boundary.confirm.mock.calls[0][1]).toMatchObject({ id: f.payment.id, booking_id: 'booking-pwt' });
  });

  it('verify ("I\'ve Paid"): verified with the right key, finalized once, customer confirmed; webhook replay adds nothing', async () => {
    const f = fixture(route);

    const result = await reconcilePayment(f.sb, f.payment.id, 'ive_paid');

    expect(result.lifecycle?.status).toBe('completed');
    expect(boundary.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = boundary.fetch.mock.calls[0];
    expect(url).toBe('https://api.paystack.co/transaction/verify/REF-PWT');
    expect(init.headers.Authorization).toBe(`Bearer ${ROUTES[route].key}`);
    expect(f.payment.status).toBe('success');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(f.tables.platform_fees[0]).toMatchObject({ fee_total: 150, gateway_fee: 50, is_direct_transfer: ROUTES[route].directTransfer });
    expect(boundary.confirm).toHaveBeenCalledTimes(1);

    expect(await processPaystackChargeSuccess(transferCharge, 'REF-PWT', f.sb, { paymentId: f.payment.id, businessId: 'biz-pwt' })).toBe('already_finalized');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.hooks.methodWrites).toBe(1);
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(boundary.confirm).toHaveBeenCalledTimes(1);
  });
});

describe('ordinary verified Paystack method metadata', () => {
  it('web order return records Transfer before Stage 1 and retains confirmed order and fee', async () => {
    const f = fixture('held', true);
    const result = await reconcilePayment(f.sb, f.payment.id, 'payment_success');
    expect(result.lifecycle?.status).toBe('completed');
    expect(f.hooks.orderStage1Calls).toBe(1);
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.tables.orders[0]).toMatchObject({ status: 'confirmed', payment_id: f.payment.id });
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(f.tables.platform_fees[0]).toMatchObject({ fee_total: 150, gateway_fee: 50, is_direct_transfer: false });
    expect(boundary.confirm).toHaveBeenCalledTimes(1);
  });

  it('records an explicitly verified card payment', async () => {
    const f = fixture('held');
    boundary.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: true, data: { ...transferCharge, channel: 'card' } }) });
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('completed');
    expect(f.payment.payment_method).toBe('card');
  });

  it.each(['card', 'bank', 'apple_pay', 'ussd', 'qr', 'mobile_money', 'bank_transfer', 'eft', 'capitec_pay', 'payattitude'])('recognizes explicit Paystack channel %s', channel => {
    expect(normalizePaystackChannel(channel)).toBe(channel);
  });

  it.each([undefined, null, 12, '', 'BANK_TRANSFER', 'unrecognized'])('does not guess missing or invalid channel %s', async channel => {
    const f = fixture('held');
    boundary.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: true, data: { ...transferCharge, channel } }) });
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('completed');
    expect(f.payment.payment_method).toBeNull();
    expect(f.hooks.methodWrites).toBe(0);
  });

  it.each([undefined, 'OTHER-REF'])('does not enrich without the exact observed provider reference %s', async reference => {
    const f = fixture('held');
    boundary.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: true, data: { ...transferCharge, reference } }) });
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('completed');
    expect(f.payment.payment_method).toBeNull();
    expect(f.hooks.methodWrites).toBe(0);
  });

  it.each([['amount', 500001], ['currency', 'USD']])('does not enrich a provider %s mismatch', async (field, value) => {
    const f = fixture('held');
    boundary.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: true, data: { ...transferCharge, [field]: value } }) });
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('rejected');
    expect(f.payment.payment_method).toBeNull();
    expect(f.payment.status).toBe('pending');
  });

  it.each(['saved_card', 'card'])('preserves an existing %s method on Verify and webhook', async method => {
    const f = fixture('held');
    f.payment.payment_method = method;
    await reconcilePayment(f.sb, f.payment.id, 'payment_success');
    await processPaystackChargeSuccess(transferCharge, 'REF-PWT', f.sb);
    expect(f.payment.payment_method).toBe(method);
    expect(f.hooks.methodWrites).toBe(0);
  });

  it('pending webhook-first preserves an already recorded saved-card method and still records card detail fields', async () => {
    const f = fixture('held');
    f.payment.payment_method = 'saved_card';
    const cardCharge = { ...transferCharge, channel: 'card', authorization: { last4: '4081', brand: 'visa' } };
    expect(await processPaystackChargeSuccess(cardCharge, 'REF-PWT', f.sb)).toBe('finalized');
    expect(f.payment.payment_method).toBe('saved_card');
    expect(f.payment.card_last_four).toBe('4081');
    expect(f.payment.card_brand).toBe('visa');
    expect(f.hooks.methodWrites).toBe(0);
  });

  it('allows legacy pending NULL→0 authority adoption before recording the method', async () => {
    const f = fixture('held');
    f.payment.payment_authority_version = null;
    const result = await reconcilePayment(f.sb, f.payment.id, 'payment_success');
    expect(result.lifecycle?.status).toBe('completed');
    expect(f.payment.payment_authority_version).toBe(0);
    expect(f.payment.payment_method).toBe('bank_transfer');
  });

  it('keeps paid confirmation on metadata-write failure and enriches on a completed signed webhook replay', async () => {
    const f = fixture('held');
    f.hooks.methodWriteFailure = true;
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('completed');
    expect(f.payment.payment_method).toBeNull();
    expect(f.payment.status).toBe('success');
    expect(await processPaystackChargeSuccess(transferCharge, 'REF-PWT', f.sb)).toBe('already_finalized');
    expect(f.payment.payment_method).toBeNull();
    f.hooks.methodWriteFailure = false;
    expect(await processPaystackChargeSuccess(transferCharge, 'REF-PWT', f.sb)).toBe('already_finalized');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(boundary.confirm).toHaveBeenCalledTimes(1);
  });

  it('metadata-write failure on webhook-first leaves financial confirmation intact and Verify can fill it later', async () => {
    const f = fixture('held');
    f.hooks.methodWriteFailure = true;
    boundary.confirm.mockResolvedValueOnce({ status: 'completed' }).mockResolvedValueOnce({ status: 'already_completed' });
    expect(await processPaystackChargeSuccess(transferCharge, 'REF-PWT', f.sb)).toBe('finalized');
    expect(f.payment.payment_method).toBeNull();
    expect(f.payment.status).toBe('success');
    f.hooks.methodWriteFailure = false;
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('already_completed');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(boundary.confirm).toHaveBeenCalledTimes(2);
  });

  it('malformed webhook cannot overwrite a completed Verify-first method', async () => {
    const f = fixture('held');
    await reconcilePayment(f.sb, f.payment.id, 'payment_success');
    expect(await processPaystackChargeSuccess({ ...transferCharge, channel: undefined }, 'REF-PWT', f.sb)).toBe('already_finalized');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.hooks.methodWrites).toBe(1);
    expect(f.tables.platform_fees).toHaveLength(1);
  });

  it('concurrent valid Verify and malformed signed webhook converge without a second fee', async () => {
    const f = fixture('held');
    boundary.confirm.mockResolvedValueOnce({ status: 'completed' }).mockResolvedValue({ status: 'already_completed' });
    await Promise.all([
      reconcilePayment(f.sb, f.payment.id, 'payment_success'),
      processPaystackChargeSuccess({ ...transferCharge, channel: undefined }, 'REF-PWT', f.sb),
    ]);
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.payment.status).toBe('success');
    expect(f.hooks.methodWrites).toBe(1);
    expect(f.tables.platform_fees).toHaveLength(1);
  });

  it('webhook-first without an observed method creates no guess; verified return can safely fill it', async () => {
    const f = fixture('held');
    // The real sender returns already_completed when the first claim delivered.
    boundary.confirm.mockResolvedValueOnce({ status: 'completed' }).mockResolvedValueOnce({ status: 'already_completed' });
    expect(await processPaystackChargeSuccess({ ...transferCharge, channel: undefined }, 'REF-PWT', f.sb)).toBe('finalized');
    expect(f.payment.payment_method).toBeNull();
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('already_completed');
    expect(f.payment.payment_method).toBe('bank_transfer');
    expect(f.tables.platform_fees).toHaveLength(1);
    expect(boundary.confirm).toHaveBeenCalledTimes(2);
  });

  it('legacy provider override cannot be used as ordinary Verify enrichment provenance', async () => {
    const f = fixture('held');
    const result = await reconcilePayment(f.sb, f.payment.id, 'webhook', {
      status: 'verified', result: {
        provider: 'paystack', waaiioReference: 'REF-PWT', amount: 5000, currency: 'NGN',
        verifiedGatewayFee: { version: 1, supplied: true, value: 50 },
        verifiedAt: new Date().toISOString(), providerStatus: 'success',
        paymentMethod: 'bank_transfer', observedPaystackMethod: observePaystackMethod(transferCharge, 'REF-PWT'),
      },
    });
    expect(result.lifecycle?.status).toBe('completed');
    expect(f.payment.payment_method).toBeNull();
    expect(f.hooks.methodWrites).toBe(0);
  });

  it('managed card provider verification cannot enable ordinary enrichment', async () => {
    const f = fixture('held', true);
    f.tables.web_order_card_attempts = [{ id: 'attempt-pwt', business_id: 'biz-pwt', order_id: 'order-pwt', payment_id: f.payment.id, gateway: 'paystack', intent_reference: 'REF-PWT' }];
    boundary.managedVerify.mockResolvedValueOnce({ status: 'verified', result: {
      provider: 'paystack', waaiioReference: 'REF-PWT', amount: 5000, currency: 'NGN',
      verifiedGatewayFee: { version: 1, supplied: true, value: 50 },
      verifiedAt: new Date().toISOString(), providerStatus: 'success',
      paymentMethod: 'bank_transfer', observedPaystackMethod: observePaystackMethod(transferCharge, 'REF-PWT'),
    } });
    expect((await reconcilePayment(f.sb, f.payment.id, 'payment_success')).lifecycle?.status).toBe('completed');
    expect(boundary.managedVerify).toHaveBeenCalledOnce();
    expect(f.payment.payment_method).toBeNull();
    expect(f.hooks.methodWrites).toBe(0);
  });

  it('CAS preserves a concurrent method fill and distinguishes stale scope', async () => {
    const f = fixture('held');
    const observed = observePaystackMethod(transferCharge, 'REF-PWT');
    f.hooks.beforeMethodUpdate = () => { f.payment.payment_method = 'card'; };
    await persistPaystackMethod(f.sb, { ...f.payment }, observed);
    expect(f.payment.payment_method).toBe('card');

    f.payment.payment_method = null;
    f.hooks.beforeMethodUpdate = () => { f.payment.business_id = 'other-business'; };
    await persistPaystackMethod(f.sb, { ...f.payment }, observed);
    expect(f.payment.payment_method).toBeNull();
    expect(f.hooks.methodWrites).toBe(2);
  });

  it.each([
    { confirmation_terminal_reason: 'closed' }, { status: 'failed' }, { status: 'refunded' },
    { status: 'success', payment_authority_version: null }, { payment_authority_version: 2 }, { metadata: { dva: true } },
    { gateway: 'stripe' }, { business_id: null }, { gateway_reference: 'OTHER' }, { amount: 5001 }, { currency: 'USD' },
  ])('does not enrich ineligible payment %j', async patch => {
    const f = fixture('held');
    Object.assign(f.payment, patch);
    await persistPaystackMethod(f.sb, { ...f.payment }, observePaystackMethod(transferCharge, 'REF-PWT'));
    expect(f.hooks.methodWrites).toBe(0);
  });
});
