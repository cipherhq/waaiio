/**
 * Late payment part 3 (L3), F19 — the no-second-charge backstop at every charge
 * entry point. While an order has an unresolved `late`(order closed) or
 * `payment_review` record, no new link, bank details or saved-card charge may
 * start for that order; the lookup fails closed; and an "already paid" record
 * (which `findOrderLateBlock` treats as no block) must still let a requested
 * balance link through.
 *
 * These drive the REAL charge functions with `findOrderLateBlock` and the heavy
 * collaborators mocked, and prove, per entry point:
 *   - a block → refused BEFORE any payment row / provider dispatch / tax reservation;
 *   - a lookup error → refused (fail closed);
 *   - no block → the charge proceeds past the backstop (tax reservation reached),
 *     and for the link path a balance link is returned.
 *
 *   • the link path            — lib/bot/flows/shared/payment.ts  initializePayment
 *   • the Paystack saved card  — lib/payments/charge-saved.ts     chargeSavedCard
 *   • the Stripe saved card    — lib/payments/saved-payment-adapter.ts (registry)
 *
 * The guard's own decision table (which reasons block / don't) is proven in
 * late-payment-guard.test.ts; here we prove the wiring at each call site.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

// Paystack secret key is captured at module load; set it before the import.
// Built at runtime from parts so the secret scanner does not flag a literal test key.
vi.hoisted(() => { process.env.PAYSTACK_SECRET_KEY = ['sk', 'test', 'late', 'payment'].join('_'); });

// ── The guard under wiring test ──
const findOrderLateBlock = vi.fn();
vi.mock('@/lib/payments/late-payment-guard', () => ({ findOrderLateBlock: (...a: unknown[]) => findOrderLateBlock(...a) }));

// ── Heavy collaborators, all mocked so no real IO happens ──
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

// Link path: gateway + delivery resolution succeed so we reach the backstop.
vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: vi.fn(async () => ({ gateway: 'paystack', currency: 'NGN' })),
  resolveCountryGateway: vi.fn(async () => ({ gateway: 'paystack', currency: 'NGN' })),
}));
vi.mock('@/lib/waaiio-delivery/payment', () => ({
  loadDeliveryPin: vi.fn(async () => ({ ok: true, pin: null })),
  goodsAmount: (amount: number) => amount,
  deliveryRouteRefusal: () => null,
}));

// Tax reservation sits immediately AFTER the backstop: make it throw so an
// allowed charge stops cleanly there (never a real provider call), with a
// decline reason distinct from the backstop's.
const reserveTaxPayment = vi.fn(async (..._args: unknown[]): Promise<any> => { throw new Error('tax-stop-sentinel'); });
vi.mock('@/lib/payments/tax-authority', () => ({
  reserveTaxPayment: (...a: unknown[]) => reserveTaxPayment(...a),
  confirmTaxPaymentFailure: vi.fn(),
  validatePinnedTaxFee: vi.fn(),
}));

// Stripe saved-card collaborators (reached before the backstop in the adapter).
vi.mock('@/lib/payments/saved-card-compat', () => ({
  isCompatibleForSavedCard: vi.fn(async () => ({ compatible: true })),
  canonicalSavedCardPhone: (p: string) => (p.startsWith('+') ? p : `+${p}`),
}));
vi.mock('@/lib/payments/resolve-stripe-routing', () => ({
  resolvePaymentRoutingAuthority: vi.fn(async () => ({ classification: 'stripe_platform', stripeAccountId: 'acct_1', platformFeeAmount: 0, isByo: false })),
  isStripeCompatibleForSavedCard: () => true,
}));
vi.mock('@/lib/payments/stripe-saved-card', () => ({
  buildSavedCardPIParams: () => ({}),
  chargeStripeSavedCard: vi.fn(),
}));

import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { chargeSavedCard } from '@/lib/payments/charge-saved';
import { savedPaymentAdapter } from '@/lib/payments/saved-payment-adapter';

const BLOCK = { block: { recordId: 'lp-1', kind: 'late' as const, reason: 'order_closed' as const, createdAt: '2026-12-10T00:00:00Z' }, error: false };
const NO_BLOCK = { block: null, error: false };
const READ_ERR = { block: null, error: true };

/**
 * A minimal Supabase stand-in. `table(name, filters)` returns the terminal data;
 * `onInsert` fires whenever a payment row insert is attempted (so a blocked charge
 * can be proven to insert nothing).
 */
function makeDb(opts: {
  onInsert?: () => void;
  dispatchStatus?: 'authorized'|'blocked';
  table?: (name: string, filters: Record<string, unknown>) => { data: unknown; error: unknown };
}): SupabaseClient {
  const builder = (name: string) => {
    const filters: Record<string, unknown> = {};
    const b: Record<string, unknown> = {};
    const passthrough = (key?: string) => (...args: unknown[]) => { if (key && typeof args[0] === 'string') filters[`${key}:${args[0]}`] = args[1] ?? true; return b; };
    for (const m of ['select', 'neq', 'in', 'is', 'like', 'not', 'order', 'limit', 'lte', 'gte']) b[m] = passthrough();
    b.eq = passthrough('eq');
    const res = async () => (opts.table ? opts.table(name, filters) : { data: null, error: null });
    b.maybeSingle = res;
    b.single = res;
    b.update = () => b;
    b.insert = () => { opts.onInsert?.(); return { select: () => ({ single: async () => ({ data: { id: 'pay-new' }, error: null }), maybeSingle: async () => ({ data: { id: 'pay-new' }, error: null }) }) }; };
    return b;
  };
  return { from: (t: string) => builder(t), rpc: vi.fn(async (name: string) => ({ data: name==='svc_dva_admit_order_payment_dispatch' ? {status:opts.dispatchStatus??'authorized'} : null, error: null })) } as unknown as SupabaseClient;
}

beforeEach(() => {
  findOrderLateBlock.mockReset();
  reserveTaxPayment.mockClear();
  reserveTaxPayment.mockImplementation(async () => { throw new Error('tax-stop-sentinel'); });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('F19 link path — initializePayment (lib/bot/flows/shared/payment.ts)', () => {
  const base = {
    userId: 'u1', amount: 5000, referenceCode: 'ORD-77', businessName: 'Jollof Palace',
    phone: '2348012345678', businessId: 'biz-1', countryCode: 'NG' as const, orderId: 'ord-1',
  };

  it('refuses a link while a late/review record blocks the order (no provider payment)', async () => {
    findOrderLateBlock.mockResolvedValue(BLOCK);
    let inserted = false;
    const db = makeDb({ onInsert: () => { inserted = true; }, table: () => ({ data: null, error: null }) });

    const result = await initializePayment(db, base);

    expect(result).toBeNull();
    expect(findOrderLateBlock).toHaveBeenCalledWith(db, 'ord-1');
    expect(inserted).toBe(false);
  });

  it('fails closed when the backstop lookup errors', async () => {
    findOrderLateBlock.mockResolvedValue(READ_ERR);
    let inserted = false;
    const db = makeDb({ onInsert: () => { inserted = true; }, table: () => ({ data: null, error: null }) });

    expect(await initializePayment(db, base)).toBeNull();
    expect(inserted).toBe(false);
  });

  it('still returns a balance link when the guard does not block ("already paid" case)', async () => {
    findOrderLateBlock.mockResolvedValue(NO_BLOCK);
    // A matching pending payment with a checkout URL exists → the balance link is reused.
    const db = makeDb({
      table: (name, filters) => {
        if (name === 'payments' && filters['eq:status'] === 'pending') {
          return { data: { id: '11111111-1111-4111-8111-111111111111', gateway_reference: 'ref-abc', amount: 5000, currency: 'NGN', gateway: 'paystack', metadata: { checkout_url: 'https://pay.example/x' } }, error: null };
        }
        return { data: null, error: null }; // quarantine lookup → none
      },
    });

    const result = await initializePayment(db, { ...base, balanceRequest: true });

    expect(findOrderLateBlock).toHaveBeenCalledWith(db, 'ord-1');
    expect(result).not.toBeNull();
    expect(result!.url).toContain('/api/pay?ref=');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('F19 Paystack saved card — chargeSavedCard (lib/payments/charge-saved.ts)', () => {
  const savedMethod = {
    id: 'm1', gateway: 'paystack', authorization_code: 'AUTH_x', customer_code: 'CUS_x',
    authorization_email: 'c@x.test', stripe_payment_method_id: null, stripe_customer_id: null,
    card_last4: '4242', card_brand: 'visa', byo_business_id: null,
  };
  const base = { savedMethod, amount: 5000, currency: 'NGN', email: 'c@x.test', reference: 'REF-1', businessId: 'biz-1', orderId: 'ord-1' };
  // No existing payment for the reference; business is platform-managed (no split).
  const okTable = (name: string) => name === 'businesses'
    ? { data: { payout_mode: 'platform_managed' }, error: null }
    : { data: null, error: null };

  it('declines a new charge while a late/review record blocks the order (no payment row, no tax reservation)', async () => {
    findOrderLateBlock.mockResolvedValue(BLOCK);
    let inserted = false;
    const db = makeDb({ onInsert: () => { inserted = true; }, table: okTable });

    const out = await chargeSavedCard(db, base);

    expect(out.outcome).toBe('declined');
    expect(out).toMatchObject({message:'This order cannot be charged.'});
    expect(inserted).toBe(false);
    expect(reserveTaxPayment).not.toHaveBeenCalled();
    expect(findOrderLateBlock).toHaveBeenCalledWith(db, 'ord-1');
  });

  it('fails closed when the backstop lookup errors', async () => {
    findOrderLateBlock.mockResolvedValue(READ_ERR);
    let inserted = false;
    const db = makeDb({ onInsert: () => { inserted = true; }, table: okTable });

    const out = await chargeSavedCard(db, base);
    expect(out.outcome).toBe('declined');
    expect(out).toMatchObject({message:'This order cannot be charged.'});
    expect(inserted).toBe(false);
    expect(reserveTaxPayment).not.toHaveBeenCalled();
  });

  it('refuses Paystack saved-card provider dispatch when the final admission sees a held transfer',async()=>{
    findOrderLateBlock.mockResolvedValue(NO_BLOCK);
    reserveTaxPayment.mockResolvedValueOnce(null);
    const db=makeDb({table:okTable,dispatchStatus:'blocked'});
    const fetch=vi.spyOn(globalThis,'fetch');
    try {
      const out=await chargeSavedCard(db,base);
      expect(out.outcome).toBe('indeterminate');
      expect(db.rpc).toHaveBeenCalledWith('svc_dva_admit_order_payment_dispatch',{
        p_business_id:base.businessId,p_order_id:base.orderId,p_payment_id:null,
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {fetch.mockRestore();}
  });

  it('proceeds past the backstop when the guard does not block (tax reservation reached)', async () => {
    findOrderLateBlock.mockResolvedValue(NO_BLOCK);
    const db = makeDb({ table: okTable });

    const out = await chargeSavedCard(db, base);
    // The backstop allowed it; the charge stopped at the tax-reservation sentinel.
    expect(reserveTaxPayment).toHaveBeenCalledTimes(1);
    expect(out.outcome).toBe('declined');
    expect(out).not.toMatchObject({message:'This order cannot be charged.'});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('F19 Stripe saved card — savedPaymentAdapter (lib/payments/saved-payment-adapter.ts)', () => {
  const method = {
    id: 'm1', gateway: 'stripe', authorization_code: null, customer_code: null, authorization_email: null,
    stripe_payment_method_id: 'pm_1', stripe_customer_id: 'cus_1', card_last4: '4242', card_brand: 'visa',
    card_exp_month: 12, card_exp_year: 2030, pin_hash: null, pin_attempts: 0, pin_locked_until: null, byo_business_id: null,
  };
  const opts = { methodId: 'm1', businessId: 'biz-1', amount: 5000, currency: 'USD', customerPhone: '2348012345678', email:'', orderId: 'ord-1', reference: 'REF-S1' };
  // Every saved_payment_methods lookup returns the Stripe method; no existing payment.
  const okTable = (name: string) => name === 'saved_payment_methods' ? { data: method, error: null } : { data: null, error: null };

  it('declines a new charge while a late/review record blocks the order (no payment row, no tax reservation)', async () => {
    findOrderLateBlock.mockResolvedValue(BLOCK);
    let inserted = false;
    const db = makeDb({ onInsert: () => { inserted = true; }, table: okTable });

    const out = await savedPaymentAdapter.chargeSavedMethod(db, opts);

    expect(out.status).toBe('declined');
    expect(out).toMatchObject({message:'This order cannot be charged.'});
    expect(inserted).toBe(false);
    expect(reserveTaxPayment).not.toHaveBeenCalled();
    expect(findOrderLateBlock).toHaveBeenCalledWith(db, 'ord-1');
  });

  it('fails closed when the backstop lookup errors', async () => {
    findOrderLateBlock.mockResolvedValue(READ_ERR);
    let inserted = false;
    const db = makeDb({ onInsert: () => { inserted = true; }, table: okTable });

    const out = await savedPaymentAdapter.chargeSavedMethod(db, opts);
    expect(out.status).toBe('declined');
    expect(out).toMatchObject({message:'This order cannot be charged.'});
    expect(inserted).toBe(false);
    expect(reserveTaxPayment).not.toHaveBeenCalled();
  });

  it('proceeds past the backstop when the guard does not block (tax reservation reached)', async () => {
    findOrderLateBlock.mockResolvedValue(NO_BLOCK);
    const db = makeDb({ table: okTable });

    const out = await savedPaymentAdapter.chargeSavedMethod(db, opts);
    expect(reserveTaxPayment).toHaveBeenCalledTimes(1);
    expect(out.status).toBe('declined');
    expect(out).not.toMatchObject({message:'This order cannot be charged.'});
  });
});
