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

const h = vi.hoisted(() => ({ client: null as unknown, paystack: new Map<string, Record<string, unknown>>(), emails: 0 }));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => { throw new Error('no cookie client in this test'); } }));
vi.mock('@/lib/onboarding/finalize', () => ({ finalizeOnboarding: async () => undefined }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ country_plan_price: null, country_discount: null, annual_discount_percentage: 0, quarterly_discount_percentage: 0 }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => { h.emails += 1; return { sent: true }; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { pool, q, user, shop } from './fixtures/late-payment-world';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { runOnboardingVerify } from '@/lib/onboarding/verify-subscription';
import { activateFirstPaystackSubscription } from '@/lib/payments/paystack-first-subscription';
import { POST as webhookPOST } from '@/app/api/payments/webhook/route';

const KEY = ['not', 'a', 'real', 'signing', 'key'].join('-');
let PRICE_MINOR = 0; // read from the replayed countries row at run time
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
  plan: { plan_code: 'PLN_synthetic', interval: 'monthly', currency: 'NGN', amount: PRICE_MINOR },
  customer: { customer_code: cust, email: 'owner@example.test' },
});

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
    return { json: async () => ({ status: true, data }) };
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
});
