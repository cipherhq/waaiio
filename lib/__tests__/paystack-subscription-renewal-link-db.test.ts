/**
 * Paystack Pro/Premium renewals link to the shop's subscription, on real PostgreSQL 17 with every
 * migration applied (catalog-oracle replay).
 *
 * The first paid charge (browser verify or the webhook) must save the Paystack customer code from
 * Paystack's own verify response; subscription.create, delivered through the REAL signed webhook
 * route, must then link the new Paystack subscription code to that shop only; and a renewal charge
 * for the linked code must extend the period exactly once through the existing role-C path
 * (subscription_payments evidence + activate_paid_subscription). A customer code shared by two
 * unlinked shops links neither. Only the Paystack HTTP verify, onboarding finalization, platform
 * settings and outbound email are stubbed.
 *
 * Amounts are synthetic. Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const h = vi.hoisted(() => {
  // Read at import by the Paystack helpers, so set before any of them loads.
  process.env.PAYSTACK_SECRET_KEY = ['not', 'a', 'real', 'signing', 'key'].join('-');
  return { client: null as unknown, paystack: new Map<string, Record<string, unknown>>(), emails: 0, planPrice: null as unknown };
});

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => { throw new Error('no cookie client in this test'); } }));
vi.mock('@/lib/onboarding/finalize', () => ({ finalizeOnboarding: async () => undefined }));
vi.mock('@/lib/platformSettings', () => ({
  // The plan-price override carries the synthetic Paystack plan codes (at the countries price, so no amount changes).
  loadPlatformSettings: async () => ({ country_plan_price: h.planPrice, country_discount: null, annual_discount_percentage: 0, quarterly_discount_percentage: 0 }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => { h.emails += 1; return { sent: true }; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import * as Sentry from '@sentry/nextjs';
import { resetFailureThrottle } from '@/lib/observability/report-failure';
import { pool, q, user, shop } from './fixtures/late-payment-world';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { runOnboardingVerify } from '@/lib/onboarding/verify-subscription';
import { activateFirstPaystackSubscription } from '@/lib/payments/paystack-first-subscription';
import { POST as webhookPOST } from '@/app/api/payments/webhook/route';

const KEY = ['not', 'a', 'real', 'signing', 'key'].join('-');
let PRICE_MINOR = 0; // read from the replayed countries row at run time
// Synthetic Paystack plan codes, supplied through the plan-price override (a replayed countries row carries none).
const PLAN_CODE = 'PLN_test_growth';
const OTHER_PLAN_CODE = 'PLN_test_business';
const INCLUDED_MINOR = 4321; // synthetic included allowance
const DAY = 86_400_000;
const code = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

type World = { owner: string; biz: string; ref: string; cust: string; data: Record<string, unknown> };

async function world(cust = code('CUS')): Promise<World> {
  const owner = await user();
  const biz = await shop(owner);
  // An active shared-number shop must have its shared number assigned (chk_shared_requires_channel).
  const [channel] = await q(`INSERT INTO public.whatsapp_channels (phone_number, phone_number_id, country_code, channel_type, is_active, provider)
    VALUES ($1, $2, 'NG', 'shared', true, 'meta_cloud') RETURNING id`, [`prl${biz.slice(0, 15)}`, `pnid-prl-${biz}`]);
  await q(`UPDATE public.businesses SET wa_method = 'shared', assigned_channel_id = $2, subscription_tier = 'free' WHERE id = $1`, [biz, channel.id]);
  await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'payment', true)`, [biz]);
  const ref = `T-first-${randomUUID()}`;
  const data = {
    reference: ref,
    status: 'success',
    amount: PRICE_MINOR,
    currency: 'NGN',
    paid_at: new Date(Date.now() - 60_000).toISOString(),
    customer: { customer_code: cust, email: 'owner@example.test' },
    metadata: {
      type: 'whatsapp_subscription', business_id: biz, plan: 'growth', billing_interval: 'month',
      expected_amount_minor: PRICE_MINOR, user_id: owner,
    },
  };
  h.paystack.set(ref, data);
  return { owner, biz, ref, cust, data };
}

const fromBrowser = (w: World) => runOnboardingVerify({ userId: w.owner, ownerClient: supabaseOverPg(pool) }, { reference: w.ref });
const fromWebhook = (w: World) => activateFirstPaystackSubscription(supabaseOverPg(pool), w.ref, w.data);

function signed(event: string, data: Record<string, unknown>) {
  const body = JSON.stringify({ event, data });
  return webhookPOST(new NextRequest('http://localhost/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-paystack-signature': createHmac('sha512', KEY).update(body).digest('hex') },
    body,
  }));
}

// Shaped as Paystack's documented subscription.create event: no metadata, no transaction reference.
const subscriptionCreate = (cust: string, subCode: string) => signed('subscription.create', {
  domain: 'test', status: 'active', subscription_code: subCode, amount: PRICE_MINOR,
  next_payment_date: new Date(Date.now() + 29 * DAY).toISOString(), createdAt: new Date().toISOString(),
  plan: { plan_code: PLAN_CODE, interval: 'monthly', currency: 'NGN', amount: PRICE_MINOR },
  customer: { customer_code: cust, email: 'owner@example.test' },
});

/** The reasons subscription.create reported to Sentry when it failed closed (errorCode tag). */
const linkFailureReasons = () => vi.mocked(Sentry.captureException).mock.calls
  .map((c) => (c[1] as { tags?: Record<string, unknown> } | undefined)?.tags)
  .filter((t) => t?.op === 'paystack.subscription_create_link')
  .map((t) => t?.errorCode);

async function subRow(biz: string) {
  const [row] = await q(`SELECT id, status::text AS status, gateway, paystack_customer_code, paystack_subscription_code,
    current_period_start, current_period_end FROM public.subscriptions WHERE business_id = $1`, [biz]);
  return row;
}

beforeAll(async () => {
  h.client = supabaseOverPg(pool);
  process.env.PAYSTACK_SECRET_KEY = KEY;
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  const [ng] = await q(`SELECT (pricing -> 'growth' ->> 'price')::numeric AS price, payment_gateway, currency_code
    FROM public.countries WHERE code = 'NG' AND is_active`);
  // Same price as the countries row, so every expected amount is unchanged; only the plan codes are added.
  h.planPrice = { by_country: { NG: {
    growth: { price: Number(ng.price), provider_plan_refs: { paystack: PLAN_CODE } },
    business: { price: Number(ng.price) + 1, provider_plan_refs: { paystack: OTHER_PLAN_CODE } },
  } } };
  expect(ng).toMatchObject({ payment_gateway: 'paystack', currency_code: 'NGN' });
  PRICE_MINOR = Math.round(Number(ng.price) * 100);
  expect(PRICE_MINOR).toBeGreaterThan(0);
  // A config version carrying the included allowance, the newest one in force at the payments'
  // paid_at (a freshly replayed database can hold a version created minutes earlier).
  await q(`INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
    SELECT COALESCE((SELECT config_snapshot FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1), '{}'::jsonb)
      || jsonb_build_object(
        'subscription_included_minor_by_tier_currency', jsonb_build_object('growth', jsonb_build_object('NGN', $1::int)),
        'messaging_pricing', COALESCE((SELECT config_snapshot -> 'messaging_pricing' FROM public.platform_config_versions
          ORDER BY effective_from DESC LIMIT 1), '{}'::jsonb) || '{"NGN": {}}'::jsonb),
      GREATEST(now() - interval '10 minutes',
        (SELECT max(effective_from) + interval '1 millisecond' FROM public.platform_config_versions
          WHERE effective_from <= now() - interval '90 seconds'))`, [INCLUDED_MINOR]);
  const [newest] = await q(`SELECT (config_snapshot -> 'subscription_included_minor_by_tier_currency') IS NOT NULL AS ok
    FROM public.platform_config_versions WHERE effective_from <= now() - interval '60 seconds'
    ORDER BY effective_from DESC LIMIT 1`);
  expect(newest?.ok).toBe(true);
});

beforeEach(() => {
  h.emails = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const ref = decodeURIComponent(String(input).replace('https://api.paystack.co/transaction/verify/', ''));
    const data = h.paystack.get(ref);
    if (!data) throw new Error(`unexpected fetch ${input}`);
    return { ok: true, status: 200, json: async () => ({ status: true, data }) };
  }));
});

afterAll(async () => { await pool.end(); });

describe('Paystack renewal linking on real PostgreSQL', () => {
  it("the browser verify saves the customer code from Paystack's verify response", async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    expect(await subRow(w.biz)).toMatchObject({ status: 'active', gateway: 'paystack', paystack_customer_code: w.cust, paystack_subscription_code: null });
  });

  it('the webhook first-charge path saves it too', async () => {
    const w = await world();
    expect(await fromWebhook(w)).toEqual({ kind: 'activated' });
    expect(await subRow(w.biz)).toMatchObject({ status: 'active', paystack_customer_code: w.cust });
  });

  it('subscription.create links that shop only, and a redelivery changes nothing', async () => {
    const w = await world();
    const other = await world(); // a different customer, also active and unlinked
    expect((await fromBrowser(w)).status).toBe(200);
    expect((await fromBrowser(other)).status).toBe(200);
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(subCode);
    expect((await subRow(other.biz)).paystack_subscription_code).toBeNull();
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(subCode);
    const [ev] = await q(`SELECT status FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-subscription.create-${subCode}`]);
    expect(ev.status).toBe('completed');
  });

  it('subscription.create before activation is retried, then links', async () => {
    const w = await world();
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(500);
    expect(await subRow(w.biz)).toBeUndefined();
    expect((await fromBrowser(w)).status).toBe(200);
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200); // Paystack's retry reclaims the failed event
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(subCode);
  });

  it('a customer code shared by two unlinked shops links neither', async () => {
    const cust = code('CUS');
    const a = await world(cust);
    const b = await world(cust);
    expect((await fromBrowser(a)).status).toBe(200);
    expect((await fromBrowser(b)).status).toBe(200);
    expect((await subscriptionCreate(cust, code('SUB'))).status).toBe(500);
    expect((await subRow(a.biz)).paystack_subscription_code).toBeNull();
    expect((await subRow(b.biz)).paystack_subscription_code).toBeNull();
  });

  it('a shop already linked is not relinked by another subscription.create', async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    const first = code('SUB');
    expect((await subscriptionCreate(w.cust, first)).status).toBe(200);
    expect((await subscriptionCreate(w.cust, code('SUB'))).status).toBe(500);
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(first);
  });

  it('a new checkout after a cancelled subscription clears the stale code and links the new one', async () => {
    const w = await world();
    await q(`INSERT INTO public.subscriptions (business_id, plan, status, gateway, currency, amount, paystack_subscription_code,
      paystack_customer_code, current_period_start, current_period_end)
      VALUES ($1, 'growth', 'cancelled', 'paystack', 'NGN', 1, $2, $3, now() - interval '90 days', now() - interval '60 days')`,
    [w.biz, code('SUB'), w.cust]);
    expect((await fromBrowser(w)).status).toBe(200);
    expect(await subRow(w.biz)).toMatchObject({ status: 'active', paystack_subscription_code: null, paystack_customer_code: w.cust });
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(subCode);
  });

  it('a new checkout after a past_due subscription clears the stale code and links the new one', async () => {
    const w = await world();
    await q(`INSERT INTO public.subscriptions (business_id, plan, status, gateway, currency, amount, paystack_subscription_code,
      paystack_customer_code, current_period_start, current_period_end)
      VALUES ($1, 'growth', 'past_due', 'paystack', 'NGN', 1, $2, $3, now() - interval '40 days', now() - interval '10 days')`,
    [w.biz, code('SUB'), w.cust]);
    expect((await fromBrowser(w)).status).toBe(200);
    expect(await subRow(w.biz)).toMatchObject({ status: 'active', paystack_subscription_code: null, paystack_customer_code: w.cust });
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(subCode);
  });

  it("two shops of one owner: A active, B's checkout still pending; neither subscription.create links until it is unambiguous", async () => {
    const cust = code('CUS');
    const a = await world(cust);
    const b = await world(cust);
    expect((await fromBrowser(a)).status).toBe(200);
    // B's verify has written its pending row (same customer code) but not activated yet.
    await q(`INSERT INTO public.subscriptions (business_id, plan, status, gateway, currency, amount, billing_interval, paystack_customer_code,
      current_period_start, current_period_end)
      VALUES ($1, 'growth', 'pending', 'paystack', 'NGN', $2, 'month', $3, now(), now() + interval '30 days')`, [b.biz, PRICE_MINOR / 100, cust]);
    const aCode = code('SUB');
    const bCode = code('SUB');
    // Same plan, so either shop's subscription.create arriving now is ambiguous: fail closed, Sentry
    // is told, Paystack retries.
    vi.mocked(Sentry.captureException).mockClear();
    resetFailureThrottle();
    expect((await subscriptionCreate(cust, bCode)).status).toBe(500);
    expect((await subscriptionCreate(cust, aCode)).status).toBe(500);
    expect(linkFailureReasons()).toContain('ambiguous');
    expect((await subRow(a.biz)).paystack_subscription_code).toBeNull();
    expect((await subRow(b.biz)).paystack_subscription_code).toBeNull();
    // B's checkout is abandoned (row expires): A is now the only live row and links on the retry.
    await q(`UPDATE public.subscriptions SET status = 'expired' WHERE business_id = $1`, [b.biz]);
    expect((await subscriptionCreate(cust, aCode)).status).toBe(200);
    expect((await subRow(a.biz)).paystack_subscription_code).toBe(aCode);
    expect((await subRow(b.biz)).paystack_subscription_code).toBeNull();
  });

  it("two shops of one owner on different plans: a pending other-plan checkout holds the link; once active, each links its own", async () => {
    const cust = code('CUS');
    const a = await world(cust);
    const b = await world(cust);
    expect((await fromBrowser(a)).status).toBe(200);
    // B's checkout is for another plan (different amount) and still pending.
    await q(`INSERT INTO public.subscriptions (business_id, plan, status, gateway, currency, amount, billing_interval, paystack_customer_code,
      current_period_start, current_period_end)
      VALUES ($1, 'business', 'pending', 'paystack', 'NGN', $2, 'month', $3, now(), now() + interval '30 days')`, [b.biz, PRICE_MINOR / 100 + 50, cust]);
    vi.mocked(Sentry.captureException).mockClear();
    resetFailureThrottle();
    const aCode = code('SUB');
    // Pending on another plan: Paystack's figures could belong to it, so nothing is guessed.
    expect((await subscriptionCreate(cust, aCode)).status).toBe(500);
    expect(linkFailureReasons()).toEqual(['pending_other_plan']);
    expect((await subRow(a.biz)).paystack_subscription_code).toBeNull();
    // B's checkout completes on its own plan: A's retry now links A only.
    await q(`UPDATE public.subscriptions SET status = 'active' WHERE business_id = $1`, [b.biz]);
    expect((await subscriptionCreate(cust, aCode)).status).toBe(200);
    expect((await subRow(a.biz)).paystack_subscription_code).toBe(aCode);
    expect((await subRow(b.biz)).paystack_subscription_code).toBeNull();
  });

  it("wrong shop: a subscription.create with A's amount but another tier's plan code is not linked to A", async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    vi.mocked(Sentry.captureException).mockClear();
    resetFailureThrottle();
    const res = await signed('subscription.create', {
      domain: 'test', status: 'active', subscription_code: code('SUB'), amount: PRICE_MINOR,
      plan: { plan_code: OTHER_PLAN_CODE, interval: 'monthly', currency: 'NGN', amount: PRICE_MINOR },
      customer: { customer_code: w.cust, email: 'owner@example.test' },
    });
    expect(res.status).toBe(500);
    expect(linkFailureReasons()).toEqual(['plan_tier_mismatch']);
    expect((await subRow(w.biz)).paystack_subscription_code).toBeNull();
  });

  it("subscription.create whose plan amount or interval differs from the one unlinked row links nothing", async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    const other = (subCode: string, amount: number, interval: string) => signed('subscription.create', {
      domain: 'test', status: 'active', subscription_code: subCode, amount,
      plan: { plan_code: PLAN_CODE, interval, currency: 'NGN', amount },
      customer: { customer_code: w.cust, email: 'owner@example.test' },
    });
    vi.mocked(Sentry.captureException).mockClear();
    resetFailureThrottle();
    expect((await other(code('SUB'), PRICE_MINOR + 100, 'monthly')).status).toBe(500);
    expect((await other(code('SUB'), PRICE_MINOR, 'annually')).status).toBe(500);
    expect(linkFailureReasons()).toEqual(['plan_mismatch', 'plan_mismatch']);
    expect((await subRow(w.biz)).paystack_subscription_code).toBeNull();
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    expect((await subRow(w.biz)).paystack_subscription_code).toBe(subCode);
  });

  it('a renewal charge for the linked code extends the period exactly once', async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    const before = await subRow(w.biz);
    const renewalRef = `T-renew-${randomUUID()}`;
    const paidAt = new Date(new Date(before.current_period_end).getTime() - DAY).toISOString();
    const renewal = {
      reference: renewalRef, status: 'success', amount: PRICE_MINOR, currency: 'NGN', paid_at: paidAt,
      customer: { customer_code: w.cust }, plan: { plan_code: 'PLN_synthetic' },
      subscription: { subscription_code: subCode },
    };
    // two deliveries at once, then a later redelivery
    const statuses = (await Promise.all([signed('charge.success', renewal), signed('charge.success', renewal)])).map((r) => r.status);
    expect(statuses).toContain(200);
    expect((await signed('charge.success', renewal)).status).toBe(200);
    const after = await subRow(w.biz);
    expect(after.status).toBe('active');
    expect(new Date(after.current_period_start).toISOString()).toBe(paidAt);
    expect(new Date(after.current_period_end).getTime()).toBeGreaterThan(new Date(before.current_period_end).getTime());
    const evidence = await q(`SELECT provider_reference, action FROM public.subscription_payments WHERE subscription_id = $1 ORDER BY created_at`, [before.id]);
    expect(evidence.map((e) => e.provider_reference)).toEqual([w.ref, renewalRef]);
    expect(evidence[1].action).toBe('renewal');
    const grants = await q(`SELECT source_ref FROM public.messaging_allowances WHERE business_id = $1 AND type = 'subscription_included' ORDER BY created_at`, [w.biz]);
    expect(grants.map((g) => g.source_ref)).toEqual([`sub:${before.id}:${w.ref}`, `sub:${before.id}:${renewalRef}`]);
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${renewalRef}`])).toHaveLength(0);
  });

  it('a redelivered charge.success that already completed is not processed again', async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    const subCode = code('SUB');
    expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
    const renewalRef = `T-renew-${randomUUID()}`;
    const renewal = {
      reference: renewalRef, status: 'success', amount: PRICE_MINOR, currency: 'NGN', paid_at: new Date().toISOString(),
      customer: { customer_code: w.cust }, subscription: { subscription_code: subCode },
    };
    expect((await signed('charge.success', renewal)).status).toBe(200);
    const [first] = await q(`SELECT status, completed_at FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-${renewalRef}`]);
    expect(first.status).toBe('completed');
    expect((await signed('charge.success', renewal)).status).toBe(200);
    const [again] = await q(`SELECT status, completed_at FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-${renewalRef}`]);
    expect(again).toEqual(first); // left as it was: not reset to processing, not completed a second time
  });
});

// ── Renewal from invoice.update (Paystack's documented shapes; no live renewal payload captured yet) ──

// Shaped as Paystack's documented invoice.update sample (PaystackOSS doc-code-snippets, webhooks events).
function invoiceEvent(event: 'invoice.update', o: {
  subCode: string; cust: string; ref?: string; bodyAmount?: number; paid?: boolean;
}) {
  const subscription: Record<string, unknown> = {
    status: 'active', subscription_code: o.subCode, amount: o.bodyAmount ?? PRICE_MINOR,
    cron_expression: '0 0 19 * *', next_payment_date: new Date(Date.now() + 30 * DAY).toISOString(), open_invoice: null,
  };
  const paid = o.paid ?? true;
  return signed(event, {
    domain: 'test', invoice_code: code('INV'), amount: o.bodyAmount ?? PRICE_MINOR,
    period_start: new Date().toISOString(), period_end: new Date(Date.now() + 30 * DAY).toISOString(),
    status: paid ? 'success' : 'pending', paid, paid_at: paid ? new Date().toISOString() : null, description: null,
    authorization: { authorization_code: 'AUTH_synthetic', bin: '539923', last4: '2071', exp_month: '10', exp_year: '2030',
      card_type: 'MASTERCARD DEBIT', bank: 'TEST BANK', country_code: 'NG', brand: 'MASTERCARD', account_name: null },
    subscription,
    customer: { first_name: null, last_name: null, email: 'owner@example.test', customer_code: o.cust, phone: '', metadata: {}, risk_action: 'default' },
    transaction: o.ref ? { reference: o.ref, status: 'success', amount: o.bodyAmount ?? PRICE_MINOR, currency: 'NGN' } : {},
    created_at: new Date().toISOString(),
  });
}

async function linkedShop() {
  const w = await world();
  expect((await fromBrowser(w)).status).toBe(200);
  const subCode = code('SUB');
  expect((await subscriptionCreate(w.cust, subCode)).status).toBe(200);
  return { ...w, subCode, before: await subRow(w.biz) };
}

/** What Paystack's GET /transaction/verify returns for the renewal charge (the only figures used). */
function paystackHasRenewal(ref: string, cust: string, o: { amount?: number; paidAt?: string; currency?: string } = {}) {
  const paidAt = o.paidAt ?? new Date(Date.now() - 30_000).toISOString();
  h.paystack.set(ref, { reference: ref, status: 'success', amount: o.amount ?? PRICE_MINOR, currency: o.currency ?? 'NGN',
    paid_at: paidAt, customer: { customer_code: cust } });
  return paidAt;
}

const renewalCharge = (ref: string, cust: string, paidAt: string, subCode?: string) => signed('charge.success', {
  reference: ref, status: 'success', amount: PRICE_MINOR, currency: 'NGN', paid_at: paidAt,
  customer: { customer_code: cust }, plan: { plan_code: 'PLN_synthetic' },
  ...(subCode ? { subscription: { subscription_code: subCode } } : {}),
});

async function expectRenewedOnce(s: Awaited<ReturnType<typeof linkedShop>>, ref: string, paidAt: string) {
  const after = await subRow(s.biz);
  expect(after.status).toBe('active');
  expect(new Date(after.current_period_start).toISOString()).toBe(new Date(paidAt).toISOString());
  expect(new Date(after.current_period_end).getTime()).toBeGreaterThan(new Date(s.before.current_period_end).getTime());
  const evidence = await q(`SELECT provider_reference, action, amount FROM public.subscription_payments WHERE subscription_id = $1 ORDER BY created_at`, [s.before.id]);
  expect(evidence.map((e) => e.provider_reference)).toEqual([s.ref, ref]);
  expect(evidence[1]).toMatchObject({ action: 'renewal', amount: PRICE_MINOR });
  const grants = await q(`SELECT source_ref FROM public.messaging_allowances WHERE business_id = $1 AND type = 'subscription_included' ORDER BY created_at`, [s.biz]);
  expect(grants.map((g) => g.source_ref)).toEqual([`sub:${s.before.id}:${s.ref}`, `sub:${s.before.id}:${ref}`]);
}

async function expectNotRenewed(s: Awaited<ReturnType<typeof linkedShop>>) {
  const after = await subRow(s.biz);
  expect(new Date(after.current_period_end).toISOString()).toBe(new Date(s.before.current_period_end).toISOString());
  expect(await q(`SELECT 1 FROM public.subscription_payments WHERE subscription_id = $1`, [s.before.id])).toHaveLength(1);
}

describe('Paystack renewal from invoice.update on real PostgreSQL', () => {
  it('a paid invoice.update renews from Paystack\'s verified figures, once, and sends one receipt', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    const paidAt = paystackHasRenewal(ref, s.cust);
    h.emails = 0;
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
    expect(h.emails).toBe(1);
    // redelivery: nothing more
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
    expect(h.emails).toBe(1);
  });

  it('the invoice body\'s own figures are ignored: Paystack\'s verified amount decides', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    paystackHasRenewal(ref, s.cust, { amount: PRICE_MINOR - 100 });
    // the body claims the right price, Paystack says otherwise: refused and parked
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref, bodyAmount: PRICE_MINOR })).status).toBe(400);
    await expectNotRenewed(s);
    const [parked] = await q(`SELECT status, event_type FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${ref}`]);
    expect(parked).toMatchObject({ status: 'failed', event_type: 'unresolved_invoice_renewal' });
  });

  it('charge.success then invoice.update for the same renewal: one evidence row, one extension, one grant, one receipt', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    const paidAt = paystackHasRenewal(ref, s.cust);
    h.emails = 0;
    expect((await renewalCharge(ref, s.cust, paidAt, s.subCode)).status).toBe(200);
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
    expect(h.emails).toBe(1);
  });

  it('invoice.update then charge.success: the same', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    const paidAt = paystackHasRenewal(ref, s.cust);
    h.emails = 0;
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    expect((await renewalCharge(ref, s.cust, paidAt, s.subCode)).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
    expect(h.emails).toBe(1);
  });

  it('race: charge.success and invoice.update (twice each) at the same time converge to one renewal', async () => {
    for (let round = 0; round < 3; round++) {
      const s = await linkedShop();
      const ref = `T-renew-${randomUUID()}`;
      const paidAt = paystackHasRenewal(ref, s.cust);
      h.emails = 0;
      const statuses = (await Promise.all([
        renewalCharge(ref, s.cust, paidAt, s.subCode),
        invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref }),
        renewalCharge(ref, s.cust, paidAt, s.subCode),
        invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref }),
      ])).map((r) => r.status);
      expect(statuses).toContain(200);
      // a delivery that lost the race may ask Paystack to retry; the retry is a no-op
      expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
      await expectRenewedOnce(s, ref, paidAt);
      expect(h.emails).toBe(1);
    }
  });

  it('a renewal charge.success without a subscription code is parked, and invoice.update still renews it', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    const paidAt = paystackHasRenewal(ref, s.cust);
    expect((await renewalCharge(ref, s.cust, paidAt)).status).toBe(200); // Paystack's documented charge.success shape
    await expectNotRenewed(s);
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
  });

  it('a subscription code that matches no shop is parked, never guessed', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    paystackHasRenewal(ref, s.cust);
    expect((await invoiceEvent('invoice.update', { subCode: code('SUB'), cust: s.cust, ref })).status).toBe(200);
    await expectNotRenewed(s);
    const [parked] = await q(`SELECT status, event_type, last_error FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${ref}`]);
    expect(parked).toMatchObject({ status: 'failed', event_type: 'unresolved_invoice_renewal' });
    expect(JSON.parse(parked.last_error).reason).toBe('no_subscription_for_code');
  });

  it('a subscription code held by two rows is parked, and neither shop renews', async () => {
    const a = await linkedShop();
    const b = await linkedShop();
    await q(`UPDATE public.subscriptions SET paystack_subscription_code = $1 WHERE id = $2`, [a.subCode, b.before.id]);
    const ref = `T-renew-${randomUUID()}`;
    paystackHasRenewal(ref, a.cust);
    expect((await invoiceEvent('invoice.update', { subCode: a.subCode, cust: a.cust, ref })).status).toBe(200);
    await expectNotRenewed(a);
    await expectNotRenewed(b);
    const [parked] = await q(`SELECT last_error FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${ref}`]);
    expect(JSON.parse(parked.last_error).reason).toBe('subscription_code_ambiguous');
  });

  it('a verified transaction from another customer is parked, not applied', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    paystackHasRenewal(ref, code('CUS'));
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectNotRenewed(s);
    const [parked] = await q(`SELECT status, event_type, last_error FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-unresolved-${ref}`]);
    expect(JSON.parse(parked.last_error).reason).toBe('verified_transaction_does_not_match_subscription');
  });

  it('Paystack not confirming the transaction yet asks for a retry and writes nothing', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    h.paystack.set(ref, { reference: ref, status: 'ongoing', amount: PRICE_MINOR, currency: 'NGN' });
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(500);
    await expectNotRenewed(s);
    const paidAt = paystackHasRenewal(ref, s.cust);
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200); // the retry
    await expectRenewedOnce(s, ref, paidAt);
  });

  it('an unpaid invoice.update changes nothing and calls no one', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref, paid: false })).status).toBe(200);
    await expectNotRenewed(s);
  });

  it('an unpaid invoice.update then a paid one on the same reference renews exactly once', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref, paid: false })).status).toBe(200);
    await expectNotRenewed(s);
    expect(await q(`SELECT 1 FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-invoice.update-${ref}`])).toHaveLength(0);
    const paidAt = paystackHasRenewal(ref, s.cust);
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref })).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
  });

  it('a month renewal is checked against the amount bound at checkout, not the current list price', async () => {
    // The shop's checkout bound an amount that differs from today's list price (as after a price change).
    const s = await linkedShop();
    const BOUND_MINOR = PRICE_MINOR + 700;
    await q(`UPDATE public.subscriptions SET amount = $2 WHERE id = $1`, [s.before.id, BOUND_MINOR / 100]);
    const ref = `T-renew-${randomUUID()}`;
    const paidAt = paystackHasRenewal(ref, s.cust, { amount: BOUND_MINOR });
    expect((await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref, bodyAmount: BOUND_MINOR })).status).toBe(200);
    const after = await subRow(s.biz);
    expect(new Date(after.current_period_start).toISOString()).toBe(new Date(paidAt).toISOString());
    const [ev] = await q(`SELECT amount FROM public.subscription_payments WHERE provider_reference = $1`, [ref]);
    expect(ev.amount).toBe(BOUND_MINOR);
    // A charge at the list price (not the bound amount) is refused and parked.
    const ref2 = `T-renew-${randomUUID()}`;
    paystackHasRenewal(ref2, s.cust, { amount: PRICE_MINOR });
    await invoiceEvent('invoice.update', { subCode: s.subCode, cust: s.cust, ref: ref2 });
    expect(await q(`SELECT 1 FROM public.subscription_payments WHERE provider_reference = $1`, [ref2])).toHaveLength(0);
  });

  it('a completed charge.failed on a reference does not suppress a later charge.success for it', async () => {
    const s = await linkedShop();
    const ref = `T-renew-${randomUUID()}`;
    expect((await signed('charge.failed', { reference: ref, status: 'failed', amount: PRICE_MINOR, currency: 'NGN',
      customer: { customer_code: s.cust }, subscription: { subscription_code: s.subCode } })).status).toBe(200);
    const [failed] = await q(`SELECT status, event_type FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-${ref}`]);
    expect(failed).toMatchObject({ status: 'completed', event_type: 'charge.failed' });
    const paidAt = paystackHasRenewal(ref, s.cust);
    expect((await renewalCharge(ref, s.cust, paidAt, s.subCode)).status).toBe(200);
    await expectRenewedOnce(s, ref, paidAt);
    expect((await renewalCharge(ref, s.cust, paidAt, s.subCode)).status).toBe(200); // redelivery: no second renewal
    await expectRenewedOnce(s, ref, paidAt);
    const [ok] = await q(`SELECT status FROM public.processed_webhook_events WHERE event_id = $1`, [`paystack-charge.success-${ref}`]);
    expect(ok.status).toBe('completed');
  });
});
