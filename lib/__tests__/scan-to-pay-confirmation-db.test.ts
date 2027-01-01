/**
 * Scan to Pay confirmation (Stage 3) — real PostgreSQL with every migration replayed (#1760 r6 S16a).
 *
 * The real sendProactiveConfirmation runs over a Supabase client on SQL; every rpc (claim, manifest,
 * effect fences, terminate, complete) is the real database function. Only the email provider and
 * the WhatsApp channel resolver are stand-ins, and the resolver must never be reached.
 *
 * Proves:
 * - the stored step list is exactly the shop's three notices, plus the customer's emailed receipt
 *   only when they typed an email;
 * - one in-app notice with today's wording, one owner email (none when the #511 queue already
 *   holds the owner's payment email), the customer receipt with the approved wording, whitelabel
 *   honoured, and never a WhatsApp message (the shop's WhatsApp comes only from the #511 queue);
 * - a failed receipt send is not recorded as sent; a replay sends nothing again;
 * - a payment whose business differs from its link's business sends nothing and ends not_deliverable.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
import { pool, q as rows, user } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

type Row = Record<string, any>;
const { mail, resolverUsed, reportFailure } = vi.hoisted(() => {
  process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'true';
  return { mail: { sent: [] as Row[], fail: false }, resolverUsed: [] as string[], reportFailure: vi.fn() };
});
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (email: Row) => {
    mail.sent.push(email);
    return mail.fail ? { success: false, error: 'provider_down' } : { success: true };
  },
}));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    constructor() { resolverUsed.push('constructed'); }
    async resolveByBusinessId() { resolverUsed.push('resolveByBusinessId'); return null; }
    async resolveByChannelIdForBusiness() { resolverUsed.push('resolveByChannelIdForBusiness'); return null; }
  },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure }));

import { sendProactiveConfirmation } from '@/lib/payments/send-confirmation';

const q = (sql: string, values: unknown[] = []) => rows(sql, values) as Promise<Row[]>;
const db = createPgSupabase(pool) as unknown as SupabaseClient;
let owner = '';
let ownerEmail = '';

beforeAll(async () => {
  // Supabase gives service_role full rights on public tables; the replay database does not.
  await q(`DO $$ DECLARE t text; BEGIN
    FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relacl IS NULL LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
    END LOOP; END $$`);
  owner = await user();
  ownerEmail = (await q(`SELECT email FROM public.profiles WHERE id = $1`, [owner]))[0].email;
});
beforeEach(() => { mail.sent.length = 0; mail.fail = false; resolverUsed.length = 0; reportFailure.mockClear(); });
afterAll(async () => { await pool.end(); });

async function shop(o: { tier?: string; whitelabel?: boolean } = {}): Promise<{ biz: string; link: string }> {
  const biz = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, is_whitelabel)
    VALUES ($1::uuid, $2, 'Ada''s Kitchen', 's2p-c-' || $1::text, '1 St', 'Lagos', '+2348000000721', 'active', $3, 'NG', $4)`,
  [biz, owner, o.tier ?? 'free', o.whitelabel ?? false]);
  const [{ id: link }] = await q(`INSERT INTO public.payment_links (business_id, title) VALUES ($1, 'Counter') RETURNING id`, [biz]);
  return { biz, link };
}

/** A paid Scan to Pay payment, as the route writes it and Stage 2 leaves it. */
async function paid(s: { biz: string; link: string }, o: { email?: string; linkId?: string } = {}): Promise<Row> {
  const id = randomUUID();
  const metadata: Row = { payment_link_id: o.linkId ?? s.link, payment_origin: 'platform', customer_name: 'Chidi' };
  if (o.email) metadata.customer_email = o.email;
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, metadata)
    VALUES ($1::uuid, $2, 2500, 'NGN', 'paystack', 'S2PREF-' || left($1::text, 8), 'pending', $3::jsonb)`, [id, s.biz, JSON.stringify(metadata)]);
  await q(`UPDATE public.payments SET status = 'success', paid_at = now(), finalization_completed_at = now() WHERE id = $1`, [id]);
  return { id, amount: 2500, booking_id: null, invoice_id: null, campaign_id: null, reservation_id: null, order_id: null, gateway_reference: `S2PREF-${id.slice(0, 8)}` };
}

const confirm = (p: Row) => sendProactiveConfirmation(db, p as never);
const steps = async (paymentId: string) => (await q(`SELECT effect_key, status FROM public.payment_terminal_effects WHERE payment_id = $1 ORDER BY effect_key`, [paymentId]));
const notices = (biz: string) => q(`SELECT body, metadata FROM public.notifications WHERE business_id = $1`, [biz]);
const sentTo = (address: string) => mail.sent.filter(m => m.to === address);

describe('Scan to Pay Stage 3', () => {
  it('with a typed email: exact step list, one in-app notice, one owner email, the customer receipt, no WhatsApp', async () => {
    const s = await shop();
    const p = await paid(s, { email: 'buyer@example.com' });
    expect(await confirm(p)).toEqual({ status: 'completed' });
    expect((await steps(p.id)).map(r => r.effect_key)).toEqual(['customer_order_email', 'owner_notif_email', 'owner_notif_inapp', 'owner_notif_whatsapp']);
    expect((await steps(p.id)).every(r => r.status === 'completed')).toBe(true);
    const inApp = await notices(s.biz);
    expect(inApp).toHaveLength(1);
    expect(inApp[0].body).toMatch(new RegExp(`^Payment received: Counter ${p.gateway_reference}\\. Amount: `));
    expect(sentTo(ownerEmail)).toHaveLength(1);
    const receipt = sentTo('buyer@example.com');
    expect(receipt).toHaveLength(1);
    expect(receipt[0].subject).toContain('Payment Confirmed');
    expect(receipt[0].html).toMatch(/Your payment to Ada(&#39;|&#x27;|')s Kitchen has been received\. Thank you!/);
    expect(receipt[0].html).toContain(p.gateway_reference);
    expect(resolverUsed).toEqual([]);
    expect((await q(`SELECT confirmation_sent_at IS NOT NULL AS sent FROM public.payments WHERE id = $1`, [p.id]))[0].sent).toBe(true);
  });

  it('without an email: the three shop notices only, nothing to the customer', async () => {
    const s = await shop();
    const p = await paid(s);
    expect(await confirm(p)).toEqual({ status: 'completed' });
    expect((await steps(p.id)).map(r => r.effect_key)).toEqual(['owner_notif_email', 'owner_notif_inapp', 'owner_notif_whatsapp']);
    expect(mail.sent.map(m => m.to)).toEqual([ownerEmail]);
    expect(resolverUsed).toEqual([]);
  });

  it('a replay sends nothing again', async () => {
    const s = await shop();
    const p = await paid(s, { email: 'buyer@example.com' });
    await confirm(p);
    const count = mail.sent.length;
    expect(await confirm(p)).toEqual({ status: 'already_completed' });
    expect(mail.sent.length).toBe(count);
    expect(await notices(s.biz)).toHaveLength(1);
  });

  it('the owner email is not sent directly when the #511 queue already holds the owner\'s payment email', async () => {
    const s = await shop();
    await q(`INSERT INTO public.merchant_notification_recipients (business_id, label, channel, address, events, verified_at, consent_version)
      VALUES ($1, 'Owner', 'email', lower($2), ARRAY['payment']::text[], now(), 'merchant-alerts-v1')`, [s.biz, ownerEmail]);
    const p = await paid(s);
    // M721: the finalized Scan to Pay payment was captured into the queue for this recipient.
    expect(await q(`SELECT 1 FROM public.merchant_notification_deliveries WHERE source_id = $1 AND channel = 'email'`, [p.id])).toHaveLength(1);
    expect(await confirm(p)).toEqual({ status: 'completed' });
    expect(sentTo(ownerEmail)).toHaveLength(0);
  });

  it('whitelabel: the receipt carries no Waaiio branding', async () => {
    const s = await shop({ tier: 'business', whitelabel: true });
    const p = await paid(s, { email: 'buyer@example.com' });
    await confirm(p);
    const [receipt] = sentTo('buyer@example.com');
    expect(receipt.html).not.toMatch(/waaiio/i);
  });

  it('a failed receipt send is not recorded as sent', async () => {
    const s = await shop();
    const p = await paid(s, { email: 'buyer@example.com' });
    mail.fail = true;
    await confirm(p);
    const receiptStep = (await steps(p.id)).find(r => r.effect_key === 'customer_order_email');
    expect(receiptStep?.status).not.toBe('completed');
  });

  it('a payment whose business differs from its link\'s business sends nothing and ends not_deliverable', async () => {
    const a = await shop();
    const b = await shop();
    const p = await paid(a, { email: 'buyer@example.com', linkId: b.link });
    expect(await confirm(p)).toMatchObject({ status: 'not_deliverable', reason: 'scan_to_pay_business_mismatch' });
    expect(mail.sent).toEqual([]);
    expect(await notices(a.biz)).toEqual([]);
    expect(await notices(b.biz)).toEqual([]);
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect((await q(`SELECT confirmation_terminal_reason FROM public.payments WHERE id = $1`, [p.id]))[0].confirmation_terminal_reason).toBe('not_deliverable');
  });
});
