/**
 * First paid Paystack Pro/Premium charge activates from the signed charge.success webhook.
 *
 * Runs the REAL Paystack webhook route and the REAL /api/onboarding/verify route against one
 * shared in-memory database, so every ordering of the two paths is checked end to end:
 * webhook first, verify first, two webhook deliveries, and both at once. The fake models the
 * two database guarantees the chain relies on: the subscription_payments unique index
 * (subscription_id, period_start) for successful rows, and activate_paid_subscription's
 * idempotency (allowance source_ref `sub:<id>:<provider_reference>`), applied atomically as the
 * real function's row locks do. The real-database version of the concurrent case is in
 * paystack-first-subscription-concurrency-db.test.ts.
 *
 * Amounts are synthetic.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';

const KEY = 'test_hmac_signing_key_not_a_real_secret';
const OWNER = '11111111-1111-4111-8111-111111111111';
const STRANGER = '99999999-9999-4999-8999-999999999999';
const BUSINESS = '22222222-2222-4222-8222-222222222222';
const SUB_ID = '33333333-3333-4333-8333-333333333333';
const CONFIG = '55555555-5555-4555-8555-555555555555';
const PRICE_MAJOR = 12345; // synthetic plan price
const PRICE_MINOR = PRICE_MAJOR * 100;
const REF = 'T-first-sub-0001';

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  db: null as unknown as {
    business: Row;
    subscription: Row | null;
    evidence: Row[];
    allowances: string[];
    events: Map<string, Row>;
    evidenceSeq: number;
    statusLog: string[];
  },
  paystack: null as unknown as Row,
  paystackCalls: 0,
  role: 'F' as string,
  finalize: { calls: 0 },
}));

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Op = { table: string; kind: 'select' | 'insert' | 'upsert' | 'update'; values?: Row; opts?: Row; filters: Row };

async function exec(op: Op, mode: 'single' | 'maybe' | 'many'): Promise<{ data: unknown; error: unknown }> {
  await tick(); // every query is a separate round trip: lets the two paths interleave
  const { db } = h;
  const one = (row: Row | null | undefined) => {
    if (row) return { data: mode === 'many' ? [row] : row, error: null };
    if (mode === 'single') return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
    return { data: mode === 'many' ? [] : null, error: null };
  };
  switch (op.table) {
    case 'businesses': {
      if (op.kind === 'update') {
        if (op.filters.status !== undefined && db.business.status !== op.filters.status) return { data: [], error: null };
        Object.assign(db.business, op.values);
        return { data: [{ id: BUSINESS, status: db.business.status }], error: null };
      }
      return one(op.filters.id === BUSINESS ? db.business : null);
    }
    case 'countries':
      return one({ code: 'NG', payment_gateway: 'paystack', currency_code: 'NGN', pricing: { growth: { price: PRICE_MAJOR }, business: { price: PRICE_MAJOR * 3 } } });
    case 'business_capabilities':
      return { data: [{ capability: 'payment', is_enabled: true }], error: null };
    case 'platform_config_versions':
      return one({ id: CONFIG });
    case 'admin_onboarding_invites':
    case 'payments':
      return one(null);
    case 'subscriptions': {
      if (op.kind === 'upsert') {
        // ON CONFLICT (business_id) DO NOTHING when ignoreDuplicates; otherwise the row keeps its id
        // and every provided column is overwritten
        if (db.subscription && op.opts?.ignoreDuplicates) return one(null);
        db.subscription = { ...(db.subscription ?? { id: SUB_ID }), ...op.values };
        db.statusLog.push(String(db.subscription.status));
        return one({ id: db.subscription.id });
      }
      if (op.kind === 'update' && op.filters.business_id !== undefined) {
        const row = db.subscription;
        if (!row || row.business_id !== op.filters.business_id
          || (op.filters['!status'] !== undefined && row.status === op.filters['!status'])) return one(null);
        Object.assign(row, op.values);
        if (op.values?.status !== undefined) db.statusLog.push(String(row.status));
        return one({ id: row.id });
      }
      return one(db.subscription && db.subscription.business_id === op.filters.business_id ? db.subscription : null);
    }
    case 'subscription_payments': {
      if (op.kind === 'insert') {
        const v = op.values!;
        const clash = db.evidence.some((e) => e.status === 'success' && v.status === 'success'
          && e.subscription_id === v.subscription_id && e.period_start === v.period_start);
        if (clash) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_subscription_payment_period_success"' } };
        const row = { ...v, id: `pay-${++db.evidenceSeq}` };
        db.evidence.push(row);
        return one({ id: row.id });
      }
      return one(db.evidence.find((e) => e.subscription_id === op.filters.subscription_id
        && e.provider_reference === op.filters.provider_reference && e.gateway === op.filters.gateway
        && e.status === op.filters.status));
    }
    case 'processed_webhook_events': {
      const id = (op.values?.event_id ?? op.filters.event_id) as string;
      if (op.kind === 'upsert') {
        const existing = db.events.get(id);
        if (existing) return one(op.opts?.ignoreDuplicates ? null : existing);
        const row = { id, ...op.values };
        db.events.set(id, row);
        return one(row);
      }
      if (op.kind === 'update') {
        const existing = db.events.get(id);
        if (!existing || (op.filters['!status'] !== undefined && existing.status === op.filters['!status'])) return one(null);
        Object.assign(existing, op.values);
        return one(existing);
      }
      return one(db.events.get(id));
    }
    default:
      throw new Error(`Unexpected table: ${op.table}`);
  }
}

function from(table: string) {
  const op: Op = { table, kind: 'select', filters: {} };
  const q: Record<string, unknown> = {
    select: () => q,
    insert: (values: Row) => { op.kind = 'insert'; op.values = values; return q; },
    upsert: (values: Row, opts?: Row) => { op.kind = 'upsert'; op.values = values; op.opts = opts; return q; },
    update: (values: Row) => { op.kind = 'update'; op.values = values; return q; },
    eq: (column: string, value: unknown) => { op.filters[column] = value; return q; },
    neq: (column: string, value: unknown) => { op.filters[`!${column}`] = value; return q; },
    lte: () => q, order: () => q, limit: () => q, in: () => q, is: () => q,
    single: () => exec(op, 'single'),
    maybeSingle: () => exec(op, 'maybe'),
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => exec(op, 'many').then(resolve, reject),
  };
  return q;
}

// activate_paid_subscription, reduced to the parts this chain depends on, applied atomically
// (the real function holds FOR UPDATE locks on the payment, subscription and business rows).
async function rpc(fn: string, args: Row) {
  await tick();
  const { db } = h;
  if (fn !== 'activate_paid_subscription') return { data: null, error: null };
  const pay = db.evidence.find((e) => e.id === args.p_payment_id);
  const sub = db.subscription;
  if (!pay || !sub || sub.id !== pay.subscription_id) return { data: { activated: false, reason: 'no_payment_evidence' }, error: null };
  if (pay.plan !== sub.plan) return { data: { activated: false, reason: 'plan_mismatch' }, error: null };
  if (Math.abs(Number(pay.amount) / 100 - Number(sub.amount)) > 0.01) return { data: { activated: false, reason: 'amount_mismatch' }, error: null };
  const sourceRef = `sub:${sub.id}:${pay.provider_reference}`;
  if (sub.status === 'active' && db.business.subscription_tier === sub.plan && db.allowances.includes(sourceRef)) {
    return { data: { activated: true, idempotent: true }, error: null };
  }
  sub.status = 'active';
  db.statusLog.push('active');
  sub.current_period_start = pay.period_start;
  sub.current_period_end = pay.period_end;
  db.business.subscription_tier = sub.plan;
  if (!db.allowances.includes(sourceRef)) db.allowances.push(sourceRef);
  return { data: { activated: true, allowance_granted: true }, error: null };
}

const service = { from, rpc };

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => service }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: OWNER } }, error: null }) },
    from,
  }),
}));
vi.mock('@/lib/onboarding/finalize', () => ({ finalizeOnboarding: async () => { h.finalize.calls += 1; } }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ country_plan_price: null, country_discount: null, annual_discount_percentage: 0, quarterly_discount_percentage: 0 }),
}));
vi.mock('@/lib/payments/charge-role-resolver', () => ({
  resolveChargeRole: vi.fn(async () => ({ ok: true, role: h.role, signals: {}, detail: 'test' })),
}));
vi.mock('@/lib/payments/webhook-handler', () => ({ processPaystackChargeSuccess: vi.fn(async () => 'recorded'), processPaystackChargeFailed: vi.fn(async () => {}) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/observability', () => ({ getRequestId: () => 'r', generateRequestId: () => 'r' }));
vi.mock('@/lib/observability/webhooks', () => ({ createWebhookLogger: () => ({ rejected: vi.fn(), verified: vi.fn(), received: vi.fn(), ignored: vi.fn(), duplicate: vi.fn(), processed: vi.fn(), failed: vi.fn() }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

import { POST as webhookPOST } from '@/app/api/payments/webhook/route';
import { POST as verifyPOST } from '@/app/api/onboarding/verify/route';

function subscriptionMetadata(overrides: Row = {}): Row {
  return {
    type: 'whatsapp_subscription',
    business_id: BUSINESS,
    plan: 'growth',
    billing_interval: 'month',
    expected_amount_minor: PRICE_MINOR,
    user_id: OWNER,
    ...overrides,
  };
}

function chargeData(overrides: Row = {}, metadata: Row = subscriptionMetadata()): Row {
  return {
    reference: REF,
    status: 'success',
    amount: PRICE_MINOR,
    currency: 'NGN',
    paid_at: '2026-12-29T09:00:00.000Z',
    created_at: '2026-12-29T08:59:00.000Z',
    metadata,
    ...overrides,
  };
}

function webhook(data: Row = chargeData(), event = 'charge.success', signature?: string) {
  const body = JSON.stringify({ event, data });
  return webhookPOST(new NextRequest('http://localhost/api/payments/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-paystack-signature': signature ?? createHmac('sha512', KEY).update(body).digest('hex'),
    },
    body,
  }));
}

function verify() {
  return verifyPOST(new NextRequest('http://localhost/api/onboarding/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference: REF }),
  }));
}

function expectExactlyOneActivation() {
  const { db } = h;
  expect(db.subscription).toMatchObject({ id: SUB_ID, status: 'active', plan: 'growth', gateway: 'paystack', currency: 'NGN', billing_interval: 'month' });
  expect(db.business.subscription_tier).toBe('growth');
  expect(db.evidence).toHaveLength(1);
  expect(db.evidence[0]).toMatchObject({ provider_reference: REF, gateway: 'paystack', amount: PRICE_MINOR, plan: 'growth', status: 'success' });
  expect(db.allowances).toEqual([`sub:${SUB_ID}:${REF}`]);
  expect(db.events.has(`paystack-unresolved-${REF}`)).toBe(false);
}

function expectNothingActivated() {
  const { db } = h;
  expect(db.subscription).toBeNull();
  expect(db.evidence).toEqual([]);
  expect(db.allowances).toEqual([]);
  expect(db.business.subscription_tier).toBe('free');
}

beforeEach(() => {
  process.env.PAYSTACK_SECRET_KEY = KEY;
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  h.role = 'F';
  h.paystackCalls = 0;
  h.finalize.calls = 0;
  h.db = {
    business: {
      id: BUSINESS, owner_id: OWNER, subscription_tier: 'free', status: 'active', wa_method: 'shared',
      assigned_channel_id: 'ch-1', country_code: 'NG', bot_code: 'JANE01', slug: 'jane', category: 'retail',
    },
    subscription: null,
    evidence: [],
    allowances: [],
    events: new Map(),
    evidenceSeq: 0,
    statusLog: [],
  };
  // Paystack GET /transaction/verify/:reference — the server-side re-verification
  h.paystack = chargeData();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(String(url)).toBe(`https://api.paystack.co/transaction/verify/${REF}`);
    h.paystackCalls += 1;
    return { json: async () => ({ status: true, data: h.paystack }) };
  }));
});

describe('Paystack first subscription charge: webhook activates without the browser', () => {
  it('webhook alone activates the shop (payer never returned to a signed-in page)', async () => {
    const res = await webhook();
    expect(res.status).toBe(200);
    expect(h.paystackCalls).toBe(1); // re-verified with Paystack server-side
    expectExactlyOneActivation();
    expect(h.db.events.get(`paystack-${REF}`)?.status).toBe('completed');
  });

  it('webhook first, then the browser verify: still exactly one activation and the verify succeeds', async () => {
    expect((await webhook()).status).toBe(200);
    const res = await verify();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'success', plan: 'growth', business_id: BUSINESS });
    expectExactlyOneActivation();
  });

  it('browser verify first, then the webhook: no second evidence row or grant', async () => {
    const res = await verify();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'success', messaging_allowance_status: 'granted' });
    expect((await webhook()).status).toBe(200);
    expectExactlyOneActivation();
  });

  it('two webhook deliveries: the second is a duplicate and changes nothing', async () => {
    expect((await webhook()).status).toBe(200);
    expect((await webhook()).status).toBe(200);
    expect(h.paystackCalls).toBe(1);
    expectExactlyOneActivation();
  });

  it('webhook and browser verify at the same time: one active subscription, one evidence row, one grant', async () => {
    const [w, v] = await Promise.all([webhook(), verify()]);
    expect(w.status).toBe(200);
    expect(v.status).toBe(200);
    expectExactlyOneActivation();
  });

  it('an active subscription is never written back to pending by a concurrent run', async () => {
    // Every interleaving of the two paths: shift the browser verify's start by 0..12 round trips.
    for (let delay = 0; delay <= 12; delay++) {
      h.db.subscription = null; h.db.evidence = []; h.db.allowances = []; h.db.events = new Map(); h.db.statusLog = [];
      h.db.business.subscription_tier = 'free';
      const delayed = async () => { for (let i = 0; i < delay; i++) await tick(); return verify(); };
      const [w, v] = await Promise.all([webhook(), delayed()]);
      expect([w.status, v.status]).toEqual([200, 200]);
      const firstActive = h.db.statusLog.indexOf('active');
      expect(firstActive).toBeGreaterThanOrEqual(0);
      expect(h.db.statusLog.slice(firstActive)).not.toContain('pending');
      expectExactlyOneActivation();
    }
  });

  it('two webhook deliveries at the same time also converge', async () => {
    const [a, b] = await Promise.all([webhook(), webhook()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expectExactlyOneActivation();
  });
});

describe('Paystack first subscription charge: refusals', () => {
  it('bad signature: rejected before anything is read or written', async () => {
    const res = await webhook(chargeData(), 'charge.success', 'not-a-valid-signature');
    expect(res.status).toBe(400);
    expect(h.paystackCalls).toBe(0);
    expect(h.db.events.size).toBe(0);
    expectNothingActivated();
  });

  it('amount mismatch at Paystack re-verification: not activated, parked for reconciliation', async () => {
    h.paystack = chargeData({ amount: PRICE_MINOR - 100 });
    const res = await webhook(chargeData({ amount: PRICE_MINOR - 100 }, subscriptionMetadata({ expected_amount_minor: PRICE_MINOR - 100 })));
    expect(res.status).toBe(200);
    expect(h.paystackCalls).toBe(1);
    expectNothingActivated();
    expect(h.db.events.get(`paystack-unresolved-${REF}`)?.status).toBe('reconciliation_required');
  });

  it('charged amount differs from the initialize price lock: refused without activation', async () => {
    const res = await webhook(chargeData({ amount: PRICE_MINOR - 100 }));
    expect(res.status).toBe(200);
    expect(h.paystackCalls).toBe(0);
    expectNothingActivated();
    expect(h.db.events.get(`paystack-unresolved-${REF}`)?.status).toBe('reconciliation_required');
  });

  it('wrong business (metadata user is not the owner): refused, nothing written', async () => {
    const meta = subscriptionMetadata({ user_id: STRANGER });
    h.paystack = chargeData({}, meta);
    const res = await webhook(chargeData({}, meta));
    expect(res.status).toBe(200);
    expectNothingActivated();
    expect(h.finalize.calls).toBe(0);
    expect(h.db.events.get(`paystack-unresolved-${REF}`)?.status).toBe('reconciliation_required');
  });

  it('wrong business (business does not exist): refused, nothing written', async () => {
    const meta = subscriptionMetadata({ business_id: '77777777-7777-4777-8777-777777777777' });
    h.paystack = chargeData({}, meta);
    const res = await webhook(chargeData({}, meta));
    expect(res.status).toBe(200);
    expectNothingActivated();
  });

  it('Paystack does not confirm the charge yet: 500 so Paystack retries, nothing written', async () => {
    h.paystack = chargeData({ status: 'pending' });
    const res = await webhook();
    expect(res.status).toBe(500);
    expect(h.db.events.get(`paystack-${REF}`)?.status).toBe('failed');
    expectNothingActivated();
    // the retry, once Paystack confirms, activates
    h.paystack = chargeData();
    expect((await webhook()).status).toBe(200);
    expectExactlyOneActivation();
  });
});

describe('Paystack first subscription charge: other charges unchanged', () => {
  it('a non-subscription charge (role F) is parked exactly as before, without re-verification', async () => {
    const res = await webhook(chargeData({}, { type: 'booking', business_id: BUSINESS }));
    expect(res.status).toBe(200);
    expect(h.paystackCalls).toBe(0);
    expectNothingActivated();
    expect(h.db.events.get(`paystack-unresolved-${REF}`)?.status).toBe('reconciliation_required');
  });

  it('a subscription charge that is not role F (renewal role C) never reaches first-charge activation', async () => {
    h.role = 'C';
    const res = await webhook(chargeData({}, subscriptionMetadata()));
    expect(res.status).toBe(200);
    expect(h.paystackCalls).toBe(0);
    expectNothingActivated();
  });
});
