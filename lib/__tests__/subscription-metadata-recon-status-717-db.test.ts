/**
 * M717 on real PostgreSQL 17 with every migration applied (catalog-oracle replay).
 *
 * Two schema gaps, proved both ways in one database: M717's own rollback puts the schema back to
 * the pre-717 state ("before"), then M717 is applied again ("after").
 *  1. public.subscriptions had no `metadata` column, so the owner downgrade route (which selects it
 *     for the Paystack email_token) answered 503 for an active Paystack plan. After M717 the token
 *     is saved from invoice.create (never logged) and the downgrade cancels at Paystack with it.
 *  2. processed_webhook_events.status refused 'reconciliation_required', so an unresolved
 *     charge.success park was never stored. After M717 it is stored once; if the park write fails,
 *     the webhook answers 500 so Paystack retries. The retry-failed-charges cron (the reader) still
 *     runs over stored parks, and its bounded batch rotates so every park gets its turn.
 *
 * Only the Paystack HTTP API, onboarding finalization, platform settings, cookie auth and outbound
 * email are stubbed; routes, RPCs, constraints and the cron are real. Amounts are synthetic.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const h = vi.hoisted(() => {
  // Read at import by the Paystack helpers, so set before any of them loads.
  process.env.PAYSTACK_SECRET_KEY = ['not', 'a', 'real', 'signing', 'key'].join('-');
  return {
    client: null as unknown,
    authUser: null as string | null,
    paystack: new Map<string, Record<string, unknown>>(),
    disables: [] as Array<Record<string, unknown>>,
    planPrice: null as unknown,
  };
});

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: h.authUser ? { id: h.authUser } : null } }) } }),
}));
vi.mock('@/lib/onboarding/finalize', () => ({ finalizeOnboarding: async () => undefined }));
vi.mock('@/lib/platformSettings', () => ({
  // The plan-price override carries the synthetic Paystack plan codes (at the countries price, so no amount changes).
  loadPlatformSettings: async () => ({ country_plan_price: h.planPrice, country_discount: null, annual_discount_percentage: 0, quarterly_discount_percentage: 0 }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => ({ sent: true }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));

import { pool, q, user, shop } from './fixtures/late-payment-world';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { runOnboardingVerify } from '@/lib/onboarding/verify-subscription';
import { POST as webhookPOST } from '@/app/api/payments/webhook/route';
import { POST as downgradePOST } from '@/app/api/subscriptions/cancel/route';
import { GET as retryChargesGET } from '@/app/api/cron/retry-failed-charges/route';

const KEY = ['not', 'a', 'real', 'signing', 'key'].join('-');
const M717 = readFileSync('supabase/migrations/717_subscription_metadata_and_reconciliation_status.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/717-subscription-metadata-and-reconciliation-status-rollback.sql', 'utf8');
let PRICE_MINOR = 0; // read from the replayed countries row at run time
// Synthetic Paystack plan code, supplied through the plan-price override (a replayed countries row carries none).
const PLAN_CODE = 'PLN_test_growth';
const DAY = 86_400_000;
const code = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

function signed(event: string, data: Record<string, unknown>) {
  const body = JSON.stringify({ event, data });
  return webhookPOST(new NextRequest('http://localhost/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-paystack-signature': createHmac('sha512', KEY).update(body).digest('hex') },
    body,
  }));
}

type Linked = { owner: string; biz: string; cust: string; subCode: string };

/** A shop whose first paid Pro charge activated (real verify) and whose Paystack subscription is linked. */
async function linkedShop(): Promise<Linked> {
  const owner = await user();
  const biz = await shop(owner);
  const cust = code('CUS');
  const subCode = code('SUB');
  // An active shared-number shop must have its shared number assigned (chk_shared_requires_channel).
  const [channel] = await q(`INSERT INTO public.whatsapp_channels (phone_number, phone_number_id, country_code, channel_type, is_active, provider)
    VALUES ($1, $2, 'NG', 'shared', true, 'meta_cloud') RETURNING id`, [`m717${biz.slice(0, 15)}`, `pnid-m717-${biz}`]);
  await q(`UPDATE public.businesses SET wa_method = 'shared', assigned_channel_id = $2, subscription_tier = 'free' WHERE id = $1`, [biz, channel.id]);
  await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'payment', true)`, [biz]);
  const ref = `T-first-${randomUUID()}`;
  h.paystack.set(ref, {
    id: Math.floor(Math.random() * 1e9), reference: ref, status: 'success', amount: PRICE_MINOR, currency: 'NGN',
    paid_at: new Date(Date.now() - 60_000).toISOString(),
    customer: { customer_code: cust, email: 'owner@example.test' },
    metadata: { type: 'whatsapp_subscription', business_id: biz, plan: 'growth', billing_interval: 'month', expected_amount_minor: PRICE_MINOR, user_id: owner },
  });
  const verified = await runOnboardingVerify({ userId: owner, ownerClient: supabaseOverPg(pool) }, { reference: ref });
  expect(verified.status).toBe(200);
  const created = await signed('subscription.create', {
    domain: 'test', status: 'active', subscription_code: subCode, amount: PRICE_MINOR,
    next_payment_date: new Date(Date.now() + 29 * DAY).toISOString(),
    plan: { plan_code: PLAN_CODE, interval: 'monthly', currency: 'NGN', amount: PRICE_MINOR },
    customer: { customer_code: cust, email: 'owner@example.test' },
  });
  expect(created.status).toBe(200);
  const [row] = await q(`SELECT status::text AS status, paystack_subscription_code FROM public.subscriptions WHERE business_id = $1`, [biz]);
  expect(row).toEqual({ status: 'active', paystack_subscription_code: subCode });
  return { owner, biz, cust, subCode };
}

/** A charge.success no authority recognises (role F): no payment row, no subscription code, no type. */
function unresolvedCharge(ref: string) {
  const data = {
    id: Math.floor(Math.random() * 1e9), reference: ref, status: 'success', amount: 123_400, currency: 'NGN',
    paid_at: new Date().toISOString(), metadata: {},
    authorization: { authorization_code: code('AUTH') },
    customer: { customer_code: code('CUS'), email: 'payer@example.test' },
  };
  h.paystack.set(ref, data);
  return signed('charge.success', data);
}

// Shaped as Paystack's documented invoice.create event (subscription carries email_token).
function invoiceCreate(subCode: string, cust: string, emailToken: string) {
  return signed('invoice.create', {
    domain: 'test', invoice_code: code('INV'), amount: PRICE_MINOR, status: 'pending', paid: false,
    period_start: new Date().toISOString(), period_end: new Date(Date.now() + 30 * DAY).toISOString(),
    subscription: { status: 'active', subscription_code: subCode, email_token: emailToken, amount: PRICE_MINOR,
      cron_expression: '0 0 28 * *', next_payment_date: new Date(Date.now() + 3 * DAY).toISOString(), open_invoice: null },
    customer: { customer_code: cust, email: 'owner@example.test' },
    transaction: {},
  });
}

async function downgrade(l: Linked) {
  // The test client returns timestamps as JS Dates (millisecond precision), while PostgREST returns
  // the exact microsecond text. Round the two snapshot timestamps M505 compares, so the snapshot the
  // route sends is the one the database holds (as it is in production). The updated_at triggers
  // would re-stamp now(), so this one test-only write runs with triggers off.
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(`UPDATE public.businesses SET updated_at = date_trunc('milliseconds', updated_at) WHERE id = $1`, [l.biz]);
    await c.query(`UPDATE public.subscriptions SET updated_at = date_trunc('milliseconds', updated_at) WHERE business_id = $1`, [l.biz]);
    await c.query('COMMIT');
  } finally { c.release(); }
  h.authUser = l.owner;
  return downgradePOST(new Request('http://localhost/api/subscriptions/cancel', {
    method: 'POST', body: JSON.stringify({ businessId: l.biz, operationId: randomUUID() }),
  }));
}

const parks = () => q(`SELECT event_id, status, event_type, last_attempted_at FROM public.processed_webhook_events
  WHERE event_id LIKE 'paystack-unresolved-%' AND status = 'reconciliation_required' ORDER BY event_id`);

beforeAll(async () => {
  h.client = supabaseOverPg(pool);
  process.env.PAYSTACK_SECRET_KEY = KEY;
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  const [ng] = await q(`SELECT (pricing -> 'growth' ->> 'price')::numeric AS price FROM public.countries WHERE code = 'NG' AND is_active`);
  // Same price as the countries row, so every expected amount is unchanged; only the plan code is added.
  h.planPrice = { by_country: { NG: { growth: { price: Number(ng.price), provider_plan_refs: { paystack: PLAN_CODE } } } } };
  PRICE_MINOR = Math.round(Number(ng.price) * 100);
  expect(PRICE_MINOR).toBeGreaterThan(0);
});

beforeEach(() => {
  h.disables = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    const u = String(input);
    if (u === 'https://api.paystack.co/subscription/disable') {
      h.disables.push(JSON.parse(init?.body ?? '{}'));
      return { ok: true, status: 200, json: async () => ({ status: true, message: 'Subscription disabled successfully' }) };
    }
    const ref = decodeURIComponent(u.replace('https://api.paystack.co/transaction/verify/', ''));
    const data = h.paystack.get(ref);
    if (!data) throw new Error(`unexpected fetch ${u}`);
    return { ok: true, status: 200, json: async () => ({ status: true, data }) };
  }));
});

afterAll(async () => { await pool.end(); });

describe('M717 on the replayed schema', () => {
  it('adds subscriptions.metadata as jsonb NOT NULL DEFAULT {} and allows reconciliation_required', async () => {
    const [col] = await q(`SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS dflt
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.subscriptions'::regclass AND a.attname = 'metadata' AND NOT a.attisdropped`);
    expect(col).toEqual({ type: 'jsonb', not_null: true, dflt: "'{}'::jsonb" });
    const [chk] = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'processed_webhook_events_status_check'`);
    expect(chk.def).toBe("CHECK ((status = ANY (ARRAY['received'::text, 'processing'::text, 'completed'::text, 'failed'::text, 'reconciliation_required'::text])))");
  });

  it('re-applying M717 changes nothing', async () => {
    await pool.query(M717);
    const [n] = await q(`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'public.subscriptions'::regclass AND attname = 'metadata' AND NOT attisdropped`);
    expect(n.n).toBe(1);
  });
});

describe('before M717 (its rollback applied) and after M717 (applied again)', () => {
  let before: Linked;
  const beforeRef = `T-unresolved-before-${randomUUID()}`;

  it('before: the downgrade route answers 503 for an active Paystack plan, and an unresolved park is refused', async () => {
    before = await linkedShop();
    await pool.query(ROLLBACK);
    const [cols] = await q(`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'public.subscriptions'::regclass AND attname = 'metadata' AND NOT attisdropped`);
    expect(cols.n).toBe(0);

    const res = await downgrade(before);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'Unable to verify active subscription' });
    expect(h.disables).toEqual([]);
    const [still] = await q(`SELECT status::text AS status FROM public.subscriptions WHERE business_id = $1`, [before.biz]);
    expect(still.status).toBe('active');

    // The constraint itself refuses the status every park writes.
    await expect(q(`INSERT INTO public.processed_webhook_events (event_id, gateway, event_type, status)
      VALUES ($1, 'paystack', 'unresolved_recurring_charge', 'reconciliation_required')`, [`probe-${randomUUID()}`]))
      .rejects.toMatchObject({ code: '23514' });
    // The webhook no longer drops it silently: the park write is checked, so Paystack is asked to retry.
    expect((await unresolvedCharge(beforeRef)).status).toBe(500);
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${beforeRef}`])).toEqual([]);

    await pool.query(M717);
  });

  it('after: the retried unresolved charge is parked once, as reconciliation_required', async () => {
    expect((await signed('charge.success', h.paystack.get(beforeRef)!)).status).toBe(200);
    expect((await signed('charge.success', h.paystack.get(beforeRef)!)).status).toBe(200);
    const rows = await q(`SELECT status, event_type FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${beforeRef}`]);
    expect(rows).toEqual([{ status: 'reconciliation_required', event_type: 'unresolved_recurring_charge' }]);
  });

  it('after: a messaging top-up charge is settled in the same request and leaves no park', async () => {
    const owner = await user();
    const biz = await shop(owner);
    const [purchase] = await q(`INSERT INTO public.messaging_topup_purchases (business_id, owner_id, package_amount_minor, currency_code, gateway)
      VALUES ($1, $2, 50000, 'NGN', 'paystack') RETURNING id`, [biz, owner]);
    const ref = `T-topup-${randomUUID()}`;
    const data = {
      id: Math.floor(Math.random() * 1e9), reference: ref, status: 'success', amount: 50000, currency: 'NGN',
      paid_at: new Date().toISOString(), metadata: { type: 'messaging_topup', purchase_id: purchase.id, business_id: biz },
      authorization: { authorization_code: code('AUTH') }, customer: { customer_code: code('CUS'), email: 'payer@example.test' },
    };
    h.paystack.set(ref, data);
    const res = await signed('charge.success', data);
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${ref}`])).toEqual([]);
    // Granted in this request (the top-up handler after the role-F step settles it).
    expect(res.status).toBe(200);
    const [p] = await q(`SELECT status, allowance_id FROM public.messaging_topup_purchases WHERE id = $1`, [purchase.id]);
    expect(p.status).toBe('completed');
    expect(p.allowance_id).toBeTruthy();
    // A truly unmatched charge still parks (the role-F park is unchanged for it).
    const lost = `T-lost-${randomUUID()}`;
    expect((await unresolvedCharge(lost)).status).toBe(200);
    expect(await q(`SELECT status FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${lost}`]))
      .toEqual([{ status: 'reconciliation_required' }]);
  });

  it('after: an unpaid invoice.update saves the email_token without taking the invoice claim', async () => {
    const token = `tok_${randomUUID().replace(/-/g, '')}`;
    const ref = `T-unpaid-${randomUUID()}`;
    expect((await signed('invoice.update', {
      domain: 'test', invoice_code: code('INV'), amount: PRICE_MINOR, status: 'pending', paid: false,
      subscription: { status: 'active', subscription_code: before.subCode, email_token: token, amount: PRICE_MINOR },
      customer: { customer_code: before.cust, email: 'owner@example.test' },
      transaction: { reference: ref, status: 'pending', amount: PRICE_MINOR, currency: 'NGN' },
    })).status).toBe(200);
    const [saved] = await q(`SELECT metadata FROM public.subscriptions WHERE business_id = $1`, [before.biz]);
    expect(saved.metadata).toEqual({ email_token: token });
    // No claim taken, so a paid invoice.update for the same reference can still renew.
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-invoice.update-${ref}`])).toEqual([]);
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_type = 'invoice.create'`)).toEqual([]);
  });

  it('after: invoice.create saves the email_token (never logged) and the downgrade cancels at Paystack with it', async () => {
    const token = `tok_${randomUUID().replace(/-/g, '')}`;
    const output: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { output.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); }));
    try {
      expect((await invoiceCreate(before.subCode, before.cust, token)).status).toBe(200);
      // A redelivery with the same token is a no-op.
      expect((await invoiceCreate(before.subCode, before.cust, token)).status).toBe(200);
    } finally { spies.forEach(s => s.mockRestore()); }
    expect(output.join('\n')).not.toContain(token);
    const [saved] = await q(`SELECT metadata FROM public.subscriptions WHERE business_id = $1`, [before.biz]);
    expect(saved.metadata).toEqual({ email_token: token });

    const res = await downgrade(before);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, downgraded: true, provider_cancellation_confirmed: true });
    expect(h.disables).toEqual([{ code: before.subCode, token }]);
    const [sub] = await q(`SELECT status::text AS status FROM public.subscriptions WHERE business_id = $1`, [before.biz]);
    const [biz] = await q(`SELECT subscription_tier::text AS tier FROM public.businesses WHERE id = $1`, [before.biz]);
    expect(sub.status).toBe('cancelled');
    expect(biz.tier).toBe('free');
  });

  it('after: invoice.create for a code that matches no shop writes nothing', async () => {
    const stranger = code('SUB');
    expect((await invoiceCreate(stranger, code('CUS'), 'tok_unused')).status).toBe(200);
    expect(await q(`SELECT 1 FROM public.subscriptions WHERE paystack_subscription_code = $1`, [stranger])).toEqual([]);
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_id LIKE 'paystack-unresolved-%' AND last_error LIKE $1`, [`%${stranger}%`])).toEqual([]);
  });

  it('after: the reconciliation cron reads stored parks, leaves unmatched ones parked, and rotates through all of them', async () => {
    // More parks than one bounded batch (20), so a stuck head could starve the rest without rotation.
    for (let i = 0; i < 22; i++) expect((await unresolvedCharge(`T-unresolved-${i}-${randomUUID()}`)).status).toBe(200);
    const start = new Date();
    const all = await parks();
    expect(all.length).toBeGreaterThan(20);
    const runs = Math.ceil(all.length / 20);
    for (let i = 0; i < runs; i++) {
      const res = await retryChargesGET(new NextRequest('http://localhost/api/cron/retry-failed-charges'));
      expect(res.status).toBe(200);
    }
    const after = await parks();
    // None is finalized (no customer subscription matches); all stay parked for a person.
    expect(after.map(r => r.event_id)).toEqual(all.map(r => r.event_id));
    // Every park was attempted within the runs: the batch rotated.
    expect(after.filter(r => new Date(r.last_attempted_at) < start)).toEqual([]);
  });
});
