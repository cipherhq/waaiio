/**
 * #1792 (r5 F5–F8, S7, S7a): the WhatsApp bot's deposit step.
 *
 * Real create_booking step. The database and the payment start are mocks; the amounts checked are the ones the bot
 * sends to the booking function (p_deposit_amount / p_total_amount) and to initializePayment.
 * - A class deposit is per spot, capped at the total for a fixed price, uncapped when the price varies (S7).
 * - "Is this a class" and "price varies" come from the booked service's own row, not the session (S7a), so the
 *   keyword and rebook paths (no _service_is_class in the session) get the same amount.
 * - Appointments, table reservations, package bookings and bookings with no service never read it (B-R5).
 * - A failed read or no row stops before the booking with the existing "could not be verified" copy.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext, PromptMessage } from '@/lib/bot/flows/types';

const initializePaymentSpy = vi.fn();
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: initializePaymentSpy }));
vi.mock('@/lib/bot/flows/shared/bank-transfer', () => ({
  checkBankTransferEligibility: vi.fn(async () => ({ qualifies: false, bankAccount: null, platformSettings: { transfer_expiry_hours: 24 } })),
  createPendingTransfer: vi.fn(async () => 'TRF-TEST-001'),
  formatBankTransferBlock: vi.fn(() => 'Bank details here'),
  BANK_ONLY_BUTTONS: [{ id: 'sent_transfer', title: "I've Sent Transfer" }],
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => ({ from: vi.fn(), rpc: vi.fn() })) }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), withContext: vi.fn(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() })) },
}));
vi.mock('@/lib/observability', () => ({ observe: vi.fn((_n: string, fn: () => unknown) => fn()) }));
vi.mock('@/lib/getPlatformFees', () => ({ getPlatformFees: vi.fn(async () => ({ feePercentage: 5, isInTrial: false })) }));
vi.mock('@/lib/trial-status', () => ({
  resolveFeatureTrialEndsAt: vi.fn().mockResolvedValue(null),
  resolveLimitTier: vi.fn(async () => 'growth'),
  resolveTrialStatus: vi.fn(async () => ({ isInTrial: false, trialEndsAt: null })),
  resolveTrialCredit: vi.fn(async () => false),
}));
vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
  resolveCountryGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
}));
vi.mock('@/lib/bot/flows/shared/capability-guard', () => ({ requireCurrentCapability: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/payments/factory', () => ({ getPaymentGateway: vi.fn(), getPaymentGatewayByName: vi.fn() }));

const VERIFY = 'Your booking terms could not be verified. Please contact the business before retrying payment.';
const CREATE_RPCS = ['book_slot_authoritative_604', 'book_with_package_authoritative_604', 'book_table_atomic'];

interface Db {
  /** The booked service's row, as the deposit step reads it; 'error' = the read fails; null = no row. */
  service: { is_class: boolean; price_is_variable: boolean } | 'error' | null;
  enrollments?: unknown[];
}

function mockDb(db: Db) {
  const tables: string[] = [];
  const serviceReads: Array<Array<[string, unknown]>> = [];
  /** The booking function's arguments: the post-commit readback returns the row as the function stored it. */
  let created: Record<string, unknown> | null = null;
  const from = vi.fn((table: string) => {
    tables.push(table);
    const eqs: Array<[string, unknown]> = [];
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'upsert', 'delete', 'neq', 'in', 'gte', 'lte', 'gt', 'lt', 'is', 'or', 'not', 'order', 'limit', 'range']) chain[m] = vi.fn(() => chain);
    chain.eq = vi.fn((col: string, val: unknown) => { eqs.push([col, val]); return chain; });
    chain.single = vi.fn(async () => {
      if (table === 'businesses') return { data: { deposit_per_guest: 0 }, error: null };
      if (table === 'bookings' && created) {
        return { data: {
          id: 'bk-1', status: Number(created.p_deposit_amount) > 0 ? 'pending' : 'confirmed',
          total_amount: created.p_total_amount, deposit_amount: created.p_deposit_amount,
          service_id: created.p_service_id ?? null, appointment_id: created.p_appointment_id ?? null,
          party_size: created.p_party_size, date: created.p_date, time: `${created.p_time}:00`,
          class_session_id: created.p_class_session_id ?? null, staff_id: created.p_staff_id ?? null, tax_snapshot: null, metadata: null,
        }, error: null };
      }
      return { data: null, error: null };
    });
    chain.maybeSingle = vi.fn(async () => {
      if (table !== 'services') return { data: null, error: null };
      serviceReads.push(eqs);
      if (db.service === 'error') return { data: null, error: { message: 'db down', code: '57014' } };
      return { data: db.service, error: null };
    });
    chain.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ data: table === 'package_enrollments' ? (db.enrollments ?? []) : null, error: null, count: 0 }).then(resolve);
    return chain;
  });
  const result = { data: { booking_id: 'bk-1', reference_code: 'WAA-1', slot_available: true, success: true }, error: null };
  const rpc = vi.fn((name: string, params?: Record<string, unknown>) => {
    if (CREATE_RPCS.includes(name)) created = params ?? null;
    return { single: vi.fn(async () => result), then: (r: (v: unknown) => unknown) => Promise.resolve(result).then(r) };
  });
  return { client: { from, rpc }, tables, serviceReads };
}

function ctxFor(db: ReturnType<typeof mockDb>, data: Record<string, unknown>, bizMeta: Record<string, unknown> = {}): FlowContext {
  const tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
  return {
    supabase: db.client as never,
    sender: { sendText: vi.fn(async () => ({ success: true })), sendButtons: vi.fn(async () => ({ success: true })) } as never,
    standalone: {
      getBotTemplates: vi.fn(async () => ({})),
      checkTierLimits: vi.fn(async () => ({ allowed: true })),
      fillTemplate: vi.fn((t?: string) => t ?? 'Booked!\nRef: WAA-1'),
    } as never,
    intelligence: { resetAbuse: vi.fn(), checkAbuse: vi.fn(() => false), classify: vi.fn(async () => null) } as never,
    t: async (s: string) => s,
    copyLang: 'en',
    from: '+2348012345678',
    session: {
      id: 'sess-1', user_id: 'user-1', business_id: 'biz-1', current_step: 'create_booking', version: 1,
      session_data: {
        // The keyword and rebook paths fill in the service and set skip_service: no _service_is_class or
        // _service_price_is_variable in the session. The row decides.
        skip_service: true,
        service_id: 'svc-1', service_name: 'Morning Yoga', service_price: 1000, service_deposit: 500,
        party_size: 1, date: tomorrow, time: '10:00', email: 'ada@example.com',
        first_name: 'Ada', last_name: 'Obi', staff_id: null, location_id: null,
        _terms_accepted: true,
        ...data,
      },
    } as never,
    business: {
      id: 'biz-1', name: 'Yoga Place', slug: 'yoga', category: 'gym' as never, flow_type: 'scheduling' as never,
      subscription_tier: 'growth', trial_ends_at: '', country_code: 'NG', metadata: { ...bizMeta },
    } as never,
  };
}

async function create(db: ReturnType<typeof mockDb>, ctx: FlowContext): Promise<PromptMessage[]> {
  const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
  const step = schedulingFlow.steps.find(s => s.id === 'create_booking')!;
  return step.prompt(ctx);
}
const createCall = (db: ReturnType<typeof mockDb>) => {
  const call = db.client.rpc.mock.calls.find(([name]) => CREATE_RPCS.includes(name as unknown as string)) as unknown as [string, Record<string, unknown>] | undefined;
  return call ? ({ name: call[0], ...call[1] } as Record<string, unknown> & { name: string }) : undefined;
};
const text = (msgs: PromptMessage[]) => JSON.stringify(msgs);

const CLASS = { is_class: true, price_is_variable: false };
const VARIABLE_CLASS = { is_class: true, price_is_variable: true };
const SERVICE = { is_class: false, price_is_variable: false };
const VARIABLE_SERVICE = { is_class: false, price_is_variable: true };

beforeEach(() => {
  initializePaymentSpy.mockReset();
  initializePaymentSpy.mockResolvedValue({ url: 'https://pay.example/x', reference: 'PAY-1' });
});

async function due(service: Db['service'], data: Record<string, unknown>, bizMeta: Record<string, unknown> = {}) {
  const db = mockDb({ service });
  const msgs = await create(db, ctxFor(db, data, bizMeta));
  return { db, msgs, call: createCall(db) };
}

describe('#1792 F6/S7 class deposit per spot (fixed price ₦1,000, deposit ₦500)', () => {
  it('1 spot → 500 (unchanged from today)', async () => {
    const { call } = await due(CLASS, { party_size: 1 });
    expect(call).toMatchObject({ p_deposit_amount: 500, p_total_amount: 1000 });
  });

  it('3 spots → 1,500, and the payment starts for 1,500 with "I\'ve Paid" (F5)', async () => {
    const { call, msgs } = await due(CLASS, { party_size: 3 });
    expect(call).toMatchObject({ p_deposit_amount: 1500, p_total_amount: 3000 });
    expect(initializePaymentSpy).toHaveBeenCalledTimes(1);
    expect(initializePaymentSpy.mock.calls[0][1]).toMatchObject({ amount: 1500, bookingId: 'bk-1', transactionCategory: 'scheduling' });
    expect(text(msgs)).toContain('https://pay.example/x');
    expect(text(msgs)).toMatch(/paid/i);
  });

  it('deposit = price, 3 spots → 3,000 (the cap holds at the total)', async () => {
    const { call } = await due(CLASS, { party_size: 3, service_deposit: 1000 });
    expect(call).toMatchObject({ p_deposit_amount: 3000, p_total_amount: 3000 });
  });

  it('a legacy deposit above the price is capped at price × spots', async () => {
    const { call } = await due(CLASS, { party_size: 3, service_deposit: 1500 });
    expect(call).toMatchObject({ p_deposit_amount: 3000, p_total_amount: 3000 });
  });

  it('a promo discount lowers the cap', async () => {
    const { call } = await due(CLASS, { party_size: 3, service_deposit: 1000, _promo_discount: 200 });
    expect(call?.p_deposit_amount).toBe(2400);
  });

  it('variable-price class, deposit 500, 3 spots → 1,500, no cap; the total is at least that', async () => {
    const { call } = await due(VARIABLE_CLASS, { party_size: 3, service_price: 100 });
    expect(call).toMatchObject({ p_deposit_amount: 1500, p_total_amount: 1500 });
  });

  it('a non-class service with a deposit and 3 guests pays one deposit (unchanged)', async () => {
    const { call } = await due(SERVICE, { party_size: 3 });
    expect(call).toMatchObject({ p_deposit_amount: 500, p_total_amount: 3000 });
  });

  it('the row decides, not the session flag: a stale _service_is_class=false still gives the per-spot amount', async () => {
    const { call } = await due(CLASS, { party_size: 3, _service_is_class: false, skip_service: undefined });
    expect(call?.p_deposit_amount).toBe(1500);
  });

  it('the service row is read for this service and this business only', async () => {
    const { db } = await due(CLASS, { party_size: 2 });
    expect(db.serviceReads).toEqual([[['id', 'svc-1'], ['business_id', 'biz-1']]]);
  });
});

describe('#1792 F7/F8 no deposit and "free" Payment Collection', () => {
  it('deposit 0 on a class: no payment, confirmed as today (no prepay category)', async () => {
    const { call } = await due(CLASS, { party_size: 3, service_deposit: 0 }, { prepay_mode: 'deposit_only' });
    expect(call).toMatchObject({ p_deposit_amount: 0 });
    expect(initializePaymentSpy).not.toHaveBeenCalled();
  });

  it('Payment Collection "free": a class deposit is not charged', async () => {
    const { call } = await due(CLASS, { party_size: 3 }, { prepay_mode: 'free' });
    expect(call).toMatchObject({ p_deposit_amount: 0 });
    expect(initializePaymentSpy).not.toHaveBeenCalled();
  });
});

describe('#1792 S7a/B6 variable-price non-class service on the keyword and rebook paths', () => {
  it('deposit above price × guests: the deposit is not capped and the total is raised to it (as the server quote)', async () => {
    const { call } = await due(VARIABLE_SERVICE, { party_size: 2, service_price: 100, service_deposit: 500 });
    expect(call).toMatchObject({ p_deposit_amount: 500, p_total_amount: 500 });
  });

  it('deposit within price × guests: deposit and total unchanged from today', async () => {
    const { call } = await due(VARIABLE_SERVICE, { party_size: 2, service_price: 1000, service_deposit: 500 });
    expect(call).toMatchObject({ p_deposit_amount: 500, p_total_amount: 2000 });
  });
});

describe('#1792 S7a read failure or no row', () => {
  it.each([['the read fails', 'error' as const], ['no row (another business)', null]])('%s → "could not be verified", no booking, no payment', async (_l, service) => {
    const { msgs, call } = await due(service, { party_size: 3 });
    expect(text(msgs)).toContain(VERIFY);
    expect(call).toBeUndefined();
    expect(initializePaymentSpy).not.toHaveBeenCalled();
  });
});

describe('#1792 S7a (B-R5) no read outside a service booking — a failing read never stops these', () => {
  it('an appointment (service_id holds the appointment id): not read, booked as today', async () => {
    const { db, msgs, call } = await due('error', { _is_appointment: true, service_id: 'appt-1', party_size: 1 });
    expect(db.tables).not.toContain('services');
    expect(text(msgs)).not.toContain(VERIFY);
    expect(call?.p_deposit_amount).toBe(500);
  });

  it('a business with no services (service_id null): not read', async () => {
    const { db, msgs, call } = await due('error', { service_id: null, service_deposit: 0, service_price: 0 });
    expect(db.tables).not.toContain('services');
    expect(text(msgs)).not.toContain(VERIFY);
    expect(call).toBeTruthy();
  });

  it('a table reservation: not read', async () => {
    const { db, msgs, call } = await due('error', {
      _is_table_reservation: true, service_id: 'svc-1', seating_resource_id: 'tbl-1', _seating_deposit: 0, _seating_duration: 90, party_size: 4,
    });
    expect(db.tables).not.toContain('services');
    expect(text(msgs)).not.toContain(VERIFY);
    expect(call?.name).toBe('book_table_atomic');
  });

  it('a package booking: not read, pays 0 on its own branch', async () => {
    const db = mockDb({
      service: 'error',
      enrollments: [{ id: 'enr-1', package_id: 'pkg-1', sessions_total: 5, sessions_used: 1, expires_at: null, is_active: true,
        service_packages: { id: 'pkg-1', service_ids: ['svc-1'], is_active: true } }],
    });
    const msgs = await create(db, ctxFor(db, { party_size: 1 }));
    expect(db.tables).not.toContain('services');
    expect(text(msgs)).not.toContain(VERIFY);
    expect(createCall(db)).toMatchObject({ name: 'book_with_package_authoritative_604', p_deposit_amount: 0 });
  });
});
