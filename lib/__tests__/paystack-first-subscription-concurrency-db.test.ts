/**
 * Paystack first Pro/Premium charge: the webhook and the browser verify activating the same
 * payment, on real PostgreSQL 17 with every migration applied (catalog-oracle replay).
 *
 * Runs the real shared authority (lib/onboarding/verify-subscription.ts) from both entry
 * points, the webhook helper and the browser path, over separate pooled connections, against
 * the real subscriptions upsert, the real uq_subscription_payment_period_success index and the
 * real activate_paid_subscription / grant_messaging_allowance functions. Only the Paystack
 * HTTP re-verification, onboarding finalization and platform settings are stubbed.
 *
 * Every ordering and the concurrent cases must end with one active subscription, one
 * subscription_payments row and one subscription_included allowance for the payment.
 * Amounts are synthetic. Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const h = vi.hoisted(() => ({ client: null as unknown, paystack: new Map<string, Record<string, unknown>>() }));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => { throw new Error('no cookie client in this test'); } }));
vi.mock('@/lib/onboarding/finalize', () => ({ finalizeOnboarding: async () => undefined }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ country_plan_price: null, country_discount: null, annual_discount_percentage: 0, quarterly_discount_percentage: 0 }),
}));

import { pool, q, user, shop } from './fixtures/late-payment-world';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { runOnboardingVerify } from '@/lib/onboarding/verify-subscription';
import { activateFirstPaystackSubscription } from '@/lib/payments/paystack-first-subscription';

// The plan price is read from the replayed countries row at run time, so no price is written here.
let PRICE_MINOR = 0;
const INCLUDED_MINOR = 4321; // synthetic included allowance

type World = { owner: string; biz: string; ref: string; data: Record<string, unknown> };

async function world(): Promise<World> {
  const owner = await user();
  const biz = await shop(owner);
  // An active shared-number shop must have its shared number assigned (chk_shared_requires_channel).
  const [channel] = await q(`INSERT INTO public.whatsapp_channels (phone_number, phone_number_id, country_code, channel_type, is_active, provider)
    VALUES ($1, $2, 'NG', 'shared', true, 'meta_cloud') RETURNING id`, [`pfs${biz.slice(0, 15)}`, `pnid-pfs-${biz}`]);
  await q(`UPDATE public.businesses SET wa_method = 'shared', assigned_channel_id = $2, subscription_tier = 'free' WHERE id = $1`, [biz, channel.id]);
  await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'payment', true)`, [biz]);
  const ref = `T-first-${randomUUID()}`;
  const data = {
    reference: ref,
    status: 'success',
    amount: PRICE_MINOR,
    currency: 'NGN',
    paid_at: new Date(Date.now() - 60_000).toISOString(),
    metadata: {
      type: 'whatsapp_subscription', business_id: biz, plan: 'growth', billing_interval: 'month',
      expected_amount_minor: PRICE_MINOR, user_id: owner,
    },
  };
  h.paystack.set(ref, data);
  return { owner, biz, ref, data };
}

const fromWebhook = (w: World) => activateFirstPaystackSubscription(supabaseOverPg(pool), w.ref, w.data);
const fromBrowser = (w: World) => runOnboardingVerify({ userId: w.owner, ownerClient: supabaseOverPg(pool) }, { reference: w.ref });

async function expectExactlyOneActivation(w: World) {
  const subs = await q(`SELECT id, status, plan, gateway FROM public.subscriptions WHERE business_id = $1`, [w.biz]);
  expect(subs).toHaveLength(1);
  expect(subs[0]).toMatchObject({ status: 'active', plan: 'growth', gateway: 'paystack' });
  const evidence = await q(`SELECT provider_reference, amount, status FROM public.subscription_payments WHERE business_id = $1`, [w.biz]);
  expect(evidence).toHaveLength(1);
  expect(evidence[0]).toMatchObject({ provider_reference: w.ref, status: 'success' });
  expect(Number(evidence[0].amount)).toBe(PRICE_MINOR);
  const grants = await q(`SELECT source_ref, amount_minor FROM public.messaging_allowances
    WHERE business_id = $1 AND type = 'subscription_included'`, [w.biz]);
  expect(grants).toHaveLength(1);
  expect(grants[0].source_ref).toBe(`sub:${subs[0].id}:${w.ref}`);
  expect(Number(grants[0].amount_minor)).toBe(INCLUDED_MINOR);
  const [biz] = await q(`SELECT subscription_tier::text AS tier, status FROM public.businesses WHERE id = $1`, [w.biz]);
  expect(biz).toMatchObject({ tier: 'growth', status: 'active' });
}

beforeAll(async () => {
  h.client = supabaseOverPg(pool);
  process.env.PAYSTACK_SECRET_KEY = ['not', 'a', 'real', 'key'].join('-'); // the Paystack call is stubbed
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  const [ng] = await q(`SELECT (pricing -> 'growth' ->> 'price')::numeric AS price, payment_gateway, currency_code
    FROM public.countries WHERE code = 'NG' AND is_active`);
  expect(ng).toMatchObject({ payment_gateway: 'paystack', currency_code: 'NGN' });
  PRICE_MINOR = Math.round(Number(ng.price) * 100);
  expect(PRICE_MINOR).toBeGreaterThan(0);
  // A config version, in force from just before the test payments, that carries the included
  // allowance for growth in NGN (the replayed history may not configure it). It must be the
  // newest version in force at the payments' paid_at (one minute ago): a freshly replayed
  // database can hold a version created only minutes earlier, so go just after the newest one.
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
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const ref = decodeURIComponent(String(input).replace('https://api.paystack.co/transaction/verify/', ''));
    const data = h.paystack.get(ref);
    if (!data) throw new Error(`unexpected fetch ${input}`);
    return { json: async () => ({ status: true, data }) };
  }));
});

afterAll(async () => { await pool.end(); });

describe('Paystack first subscription charge on real PostgreSQL: webhook and browser verify converge', () => {
  it('webhook alone activates the shop', async () => {
    const w = await world();
    expect(await fromWebhook(w)).toEqual({ kind: 'activated' });
    await expectExactlyOneActivation(w);
  });

  it('webhook first, then the browser verify', async () => {
    const w = await world();
    expect(await fromWebhook(w)).toEqual({ kind: 'activated' });
    expect((await fromBrowser(w)).status).toBe(200);
    await expectExactlyOneActivation(w);
  });

  it('browser verify first, then the webhook', async () => {
    const w = await world();
    expect((await fromBrowser(w)).status).toBe(200);
    expect(await fromWebhook(w)).toEqual({ kind: 'activated' });
    await expectExactlyOneActivation(w);
  });

  it('webhook and browser verify at the same time, repeated: always one activation', async () => {
    for (let i = 0; i < 6; i++) {
      const w = await world();
      const [hook, browser] = await Promise.all([fromWebhook(w), fromBrowser(w)]);
      expect(hook).toEqual({ kind: 'activated' });
      expect(browser.status).toBe(200);
      await expectExactlyOneActivation(w);
    }
  });

  it('two webhook deliveries at the same time, repeated: always one activation', async () => {
    for (let i = 0; i < 4; i++) {
      const w = await world();
      const [a, b] = await Promise.all([fromWebhook(w), fromWebhook(w)]);
      expect(a).toEqual({ kind: 'activated' });
      expect(b).toEqual({ kind: 'activated' });
      await expectExactlyOneActivation(w);
    }
  });

  it('a stranger named as user_id cannot activate someone else\'s shop', async () => {
    const w = await world();
    const stranger = await user();
    const meta = { ...(w.data.metadata as Record<string, unknown>), user_id: stranger };
    const data = { ...w.data, metadata: meta };
    h.paystack.set(w.ref, data);
    const out = await activateFirstPaystackSubscription(supabaseOverPg(pool), w.ref, data);
    expect(out).toMatchObject({ kind: 'refused', status: 403 });
    expect(await q(`SELECT 1 FROM public.subscriptions WHERE business_id = $1`, [w.biz])).toHaveLength(0);
    expect(await q(`SELECT 1 FROM public.subscription_payments WHERE business_id = $1`, [w.biz])).toHaveLength(0);
  });
});
