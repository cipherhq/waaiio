/**
 * Rider dispatch step 1, slice C: the WhatsApp rider handler, the outbox sender, the timer and the customer
 * delivery updates on a real PostgreSQL with every migration applied (M599 included). Every database step
 * runs through the real public.svc_ wrappers as service_role. Mocked: the signed-in user (shop routes),
 * the two-step check, the rate limiter, the logger, the translation step (identity: English) and the channel
 * lookup, which hands back a recording WhatsApp sender. Everything read or written is real.
 *
 *   switch    off: the handler claims nothing, the timer does nothing, Ready sends today's text
 *   invite    RIDER JOIN <code> joins (S-W45); On duty starts a shift on this number; Off duty ends it
 *   journey   offer sent with its buttons → Accept tap (context id) → job + pickup code to the rider,
 *             S-W30a to the customer → hand-over → on the way (template when the window is closed, with
 *             the code) → Delivered tap → four-digit code → S-W15 and S-W31; customer sends billed as
 *             delivery_update, rider sends counted
 *   F34/F36   a tap answering another message, or an id typed as text, changes nothing
 *   F44       a card PIN step keeps the four digits; the job is unchanged
 *   F71       Track is answered once per two minutes per job, through the message it answers only
 *   F39       Ready through the bulk route: a live job means no "ready for pickup" text
 *   F48       ADD RIDER from the owner's confirmed phone: name, phone, added + invite (S-W42)
 *   shop      shop_* rows complete as dashboard_only and never reach WhatsApp (Q21 fallback)
 *   timer     the cron route ticks and drains while on
 *   S8        sent once: route and cron drains at the same time send each row once; a runner that outlived
 *             its lease neither sends nor completes rows another runner took; completion is fenced by the
 *             claim; the drain itself is off with the switch; a message reference that can't be stored is
 *             logged and the message is never sent again
 * FAILS, never skips, without its disposable local database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the rider dispatch slice C tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');
process.env.TOKEN_ENCRYPTION_KEY ||= 'slice-c-test-key-0123456789abcdef0123456789abcdef';
process.env.CRON_SECRET ||= 'slice-c-cron-secret';

type Row = Record<string, any>;
const CH = '7a2d1b63-4d66-4c9f-8e66-1e4b8e2f7c02';
const m = vi.hoisted(() => ({
  service: null as unknown,
  user: null as null | { id: string; email?: string },
  sent: [] as Array<{ via: string; msg: Row; bound: string | null; id: string }>,
  onSend: null as null | (() => Promise<void>),
  beforeGuard: null as null | ((msg:Row) => Promise<void>),
  /** A rider translation that is longer than WhatsApp's 1,024-character button body (#1344). */
  longTranslation: false,
  /** M614 F16: a stand-in rider translator (own number); protected values must come through unchanged. */
  translate: null as null | ((text: string, protect: string[]) => string),
  /** M613 own-number test: a shop whose messages go out on another number. */
  channelFor: {} as Record<string, string>,
  statusTemplateApproved: false,
  customerTranslate: null as null | ((text: string, protect: string[]) => string),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: m.user }, error: null }) } }),
}));
vi.mock('@/lib/auth/two-step-gate', () => ({ sessionNeedsTwoStep: async () => false, TWO_STEP_REQUIRED_CODE: 'two_step_required' }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: async () => ({ allowed: true, remaining: 1, resetAt: 0 }),
  rateLimitResponseAsync: async () => null,
  getRateLimitKey: () => 'k',
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) }, from: (t: string) => (m.service as Row).from(t) }),
}));
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireAnyCapability: async () => ({ allowed: true }),
  requireCapability: async () => ({ allowed: true }),
}));
vi.mock('@/lib/url', async (orig) => ({ ...(await orig<Row>()), canonicalPublicOrigin: () => 'https://waaiio.com' }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/rider-dispatch/localize', () => ({
  riderLocalizer: async () => async (t: string, protect: string[] = []) =>
    (m.translate ? m.translate(t, protect) : m.longTranslation ? `${t}\n${'ọ'.repeat(1100)}` : t),
  customerLocalizer: async () => async (t: string, protect: string[] = []) => m.customerTranslate ? m.customerTranslate(t, protect) : t,
}));
vi.mock('@/lib/channels/channel-resolver', () => {
  let n = 0;
  const makeSender = () => {
    let bound: string | null = null;
    const rec = (via: string) => async (msg: Row) => {
      n += 1; const id = `wamid.c${n}.${Date.now()}`;
      let attempt: string | undefined;
      if (msg.transactionRef) {
        attempt = randomUUID();
        await q(`INSERT INTO public.message_send_attempts(id,business_id,channel_id,phone_number_id,recipient_phone,
          message_category,template_name,transaction_ref,billing_purpose,status,financial_disposition)
          VALUES($1,$2,$3,'10001',$4,$5,$6,$7,'delivery_update','sending','reserved')`,
        [attempt,bound,CH,msg.to,msg.messageCategory,msg.templateName ?? null,msg.transactionRef]);
        if(m.beforeGuard)await m.beforeGuard(msg);
        if (await msg.currentEmissionAllowed?.(attempt) !== true) {
          await q(`UPDATE public.message_send_attempts SET status='failed_send' WHERE id=$1`,[attempt]);
          const {GateBlockError}=await import('@/lib/channels/attempt-recording');
          throw new GateBlockError('synthetic guard denied');
        }
      }
      m.sent.push({ via, msg, bound, id });
      if (m.onSend) await m.onSend();
      if (attempt) await q(`UPDATE public.message_send_attempts SET status='accepted',meta_message_id=$2,meta_accepted_at=now() WHERE id=$1`, [attempt,id]);
      return { success: true, messageId: id };
    };
    return {
      bindBusiness: (id: string) => { bound = id; },
      get boundBusinessId() { return bound; },
      matchesTransport: (channelId: string, businessId: string) => channelId === CH && businessId === bound,
      enterPlatformDiscovery: () => { bound = null; },
      sendText: rec('text'), sendButtons: rec('buttons'), sendTemplate: rec('template'), sendList: rec('list'), sendImage: rec('image'),
      sendPlatformText: rec('platform_text'), sendPlatformButtons: rec('platform_buttons'), sendPlatformList: rec('platform_list'),
    };
  };
  return {
    ChannelResolver: class {
      resolveByBusinessId = async (businessId: string) => {
        const s = makeSender(); s.bindBusiness(businessId);
        return { channel: { id: m.channelFor[businessId] ?? '7a2d1b63-4d66-4c9f-8e66-1e4b8e2f7c02', channel_type: 'dedicated' }, sender: s };
      };
    },
    __makeSender: makeSender,
  };
});

// The existing resolver/Meta boundary is synthetic. The new operation fence and
// attempt/reference records execute against the same real PostgreSQL fixture.
vi.mock('@/lib/channels/template-sender-binding', async original => ({
  ...await original<typeof import('@/lib/channels/template-sender-binding')>(),
  readBinding: async (_db: unknown, businessId: string) => {
    const [business] = await q('SELECT id,name,country_code,status,assigned_channel_id,whatsapp_channel_id,wa_method FROM public.businesses WHERE id=$1', [businessId]);
    const [channel] = await q('SELECT * FROM public.whatsapp_channels WHERE id=$1', [CH]);
    if (!business || !channel || m.channelFor[businessId] && m.channelFor[businessId] !== CH) return null;
    const transport = sender(); transport.bindBusiness(businessId);
    const { WAAIIO_TEMPLATES } = await import('@/lib/channels/provision-templates');
    const legacy = WAAIIO_TEMPLATES.find(t => t.name === 'delivery_on_the_way')!;
    const template = m.statusTemplateApproved ? {
      name: 'delivery_status_track_v1', language: 'en_US', category: 'UTILITY', components: [
        { type: 'BODY', text: 'Order {{1}} from {{2}} is out for delivery. Your assigned rider is {{3}}. Tap Track for your order status and handover instructions.' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track' }] },
      ],
    } : legacy;
    return { business, channel, credential: 'synthetic-key', resolved: { sender: transport, channel, cloud: {
      matchesCredentials: () => true, getTemplates: async () => ({ data: [{ ...template, id: '1', status: 'APPROVED' }] }),
    } } };
  },
}));

import { POST as ridersPost } from '@/app/api/riders/route';
import { PUT as settingsPut } from '@/app/api/delivery/settings/route';
import { POST as orderPost } from '@/app/api/delivery/orders/[orderId]/route';
import { POST as handoverPost } from '@/app/api/handover/route';
import { POST as bulkStatus } from '@/app/api/orders/bulk-update-status/route';
import { GET as cronGet } from '@/app/api/cron/rider-dispatch/route';
import * as resolverModule from '@/lib/channels/channel-resolver';
import { handleRiderDispatchInbound, riderAfterStop, clearRiderDispatchSwitchCache } from '@/lib/rider-dispatch/inbound';
import { drainDispatchOutbox, processRow, completeRow, releaseRow } from '@/lib/rider-dispatch/outbox';
import { jobButton, customerButton, stopShop } from '@/lib/rider-dispatch/ids';
import { RIDER_WA, CUSTOMER_WA, OWNER_WA } from '@/lib/rider-dispatch/whatsapp-copy';
import { mapLink } from '@/lib/rider-dispatch/places';

const pool = new pg.Pool({ connectionString: URL_DB, max: 10, options: '-c timezone=UTC' });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const db = createPgSupabase(pool, [], undefined, undefined, true) as Row;
db.auth = { admin: { getUserById: async (id: string) => {
  const [u] = await q('SELECT id, email, email_confirmed_at, phone, phone_confirmed_at FROM auth.users WHERE id = $1', [id]);
  return { data: { user: u ?? null }, error: null };
} } };
m.service = db;

const BASE = 'http://localhost';
const send = (method: string, path: string, body: Row) =>
  new NextRequest(`${BASE}${path}`, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const json = async (res: Response) => ({ status: res.status, body: await res.json() as Row });
const ctx = (orderId: string) => ({ params: Promise.resolve({ orderId }) });
const setSwitch = async (on: boolean) => {
  await q(`UPDATE public.platform_settings SET value = $1::jsonb WHERE key = 'rider_dispatch_enabled'`, [on ? 'true' : 'false']);
  clearRiderDispatchSwitchCache();
};
let serial = 0;
const phone = () => `2347${String(Date.now() % 1e5).padStart(5, '0')}${String(serial++).padStart(4, '0')}`;
const sender = () => (resolverModule as unknown as { __makeSender: () => Row }).__makeSender();
const CHANNEL = { id: CH, channel_type: 'dedicated', business_id: null };
const inbound = (from: string, text: string, messageType = 'text', tappedMessageId: string | null = null, channel: Row = CHANNEL) =>
  handleRiderDispatchInbound({ supabase: db as never, sender: sender() as never, from, text, messageType, channel: channel as never, tappedMessageId });
const sentTo = (to: string) => m.sent.filter(x => x.msg.to === to);
const as = (u: { id: string; email?: string } | null) => { m.user = u; };

async function user(email?: string, confirmedPhone?: string) {
  const id = randomUUID();
  await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [id, email ?? `${id}@slice-c.test`]);
  if (confirmedPhone) await q('UPDATE auth.users SET phone = $2, phone_confirmed_at = now() WHERE id = $1', [id, confirmedPhone]);
  return { id, email: email ?? `${id}@slice-c.test` };
}
async function shop(ownerPhone?: string) {
  const owner = await user(undefined, ownerPhone);
  const id = randomUUID();
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Ada', 'Obi', $2) ON CONFLICT (id) DO NOTHING`, [owner.id, owner.email]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, subscription_tier, timezone, bot_code)
    VALUES ($1, 'Mama Put', $2, $3, 'NG', '1 Test Road', 'T', 'T', '+2348011111111', 'active', 'transfer', 'growth', 'Africa/Lagos', $4)`,
  [id, `slice-c-${id}`, owner.id, `MP${id.slice(0, 6).toUpperCase()}`]);
  await q('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1', [id,CH]);
  as(owner);
  const on = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: id, dispatchEnabled: true, prepMinutes: 0, leadMinutes: 10 })));
  expect(on.body).toEqual({ ok: true });
  return { id, owner };
}

/** Adds a rider through the shop route, then the rider joins with RIDER JOIN <code> through the handler. */
async function rider(s: { id: string; owner: { id: string } }, name = 'Tunde Bello') {
  as(s.owner);
  const digits = phone();
  const r = await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name, phone: `+${digits}` })));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const code = String(r.body.inviteLink).split('/').pop()!;
  expect(await inbound(digits, `RIDER JOIN ${code}`)).toBe(true);
  return { staffId: r.body.staffId as string, digits, code };
}

async function order(s: { id: string; owner: { id: string } }, status = 'ready') {
  const id = randomUUID();
  const customer = phone();
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount, delivery_address, delivery_phone)
    VALUES ($1, $2, $3, $4, 'pending', 1000, '12 Road', $5)`, [id, s.id, s.owner.id, `OR-${id.slice(0, 8)}`, `+${customer}`]);
  await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class) VALUES ($1, 'committed')`, [id]);
  await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
    VALUES ($1, $2, 1000, 'NGN', 'success', $3, 'paystack')`, [s.id, id, `p-${randomUUID()}`]);
  await q(`UPDATE public.orders SET status = $2 WHERE id = $1`, [id, status]);
  return { orderId: id, ref: `OR-${id.slice(0, 8)}`, customer };
}
/** S-W13 with the drop-off repeated (Owner 2026-12-10, D): every order() here is delivered to "12 Road". */
const pickedUp12Road = (ref: string) => RIDER_WA.pickedUpTo(ref, '12 Road', mapLink('12 Road'));
const openWindow = (customer: string) => q(`INSERT INTO public.whatsapp_inbound_receipts (channel_id, message_id, sender_phone, provider_timestamp)
  VALUES ($1, $2, $3, now() - interval '1 minute')`, [CH, `wamid.in.${randomUUID()}`, customer]);
const drain = () => drainDispatchOutbox(db as never, { limit: 100, budgetMs: 30_000 });
const job = async (orderId: string) => (await q('SELECT * FROM public.delivery_jobs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1', [orderId]))[0];

/** On duty, an order sent to riders, the offer drained; returns the offer message. */
async function offered(s: { id: string; owner: { id: string } }, r: { digits: string }) {
  expect(await inbound(r.digits, 'On duty')).toBe(true);
  const o = await order(s);
  as(s.owner);
  const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'resend' }), ctx(o.orderId)));
  expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
  await drain();
  const offer = sentTo(r.digits).find(x => x.via === 'buttons' && String(x.msg.body).startsWith('🛵 *New delivery job'));
  expect(offer, JSON.stringify(sentTo(r.digits))).toBeTruthy();
  return { ...o, offer: offer!, jobId: resend.body.job_id as string };
}

beforeAll(async () => {
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['orders','order_items','order_stock_applications','payments','products','services','bookings','whatsapp_inbound_receipts','bot_sessions','profiles','messaging_opt_outs','blocked_phones','customer_suspensions'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  await q(`INSERT INTO public.whatsapp_channels (id, business_id, channel_type, phone_number, is_active, connection_status, country_code, connection_method)
    VALUES ($1, NULL, 'shared', '+2348098765432', true, 'active', 'NG', 'shared') ON CONFLICT (id) DO NOTHING`, [CH]);
  await q(`UPDATE public.whatsapp_channels SET is_active=true,provider='meta_cloud',phone_number_id='10001',waba_id='20002' WHERE id=$1`,[CH]);
  await setSwitch(true);
}, 60_000);
beforeEach(async () => { m.sent = []; m.onSend = null; m.beforeGuard=null; m.channelFor = {}; m.statusTemplateApproved = false; m.customerTranslate = null; as(null); await setSwitch(true); vi.restoreAllMocks(); });
afterAll(async () => { await setSwitch(false); await pool.end(); });

describe('platform switch off', () => {
  it('the handler claims nothing, the timer does nothing, nothing is written', async () => {
    const s = await shop();
    const r = await rider(s);
    await setSwitch(false);
    m.sent = [];
    expect(await inbound(r.digits, 'On duty')).toBe(false);
    expect(await inbound(r.digits, 'RIDER JOIN abcdefghij')).toBe(false);
    expect(await inbound(r.digits, jobButton(randomUUID(), 'accept'), 'button', 'wamid.x')).toBe(false);
    const res = await json(await cronGet(new NextRequest(`${BASE}/api/cron/rider-dispatch`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } })));
    expect(res.body).toEqual({ enabled: false });
    expect(m.sent).toEqual([]);
    expect(await q('SELECT 1 FROM public.rider_shifts WHERE rider_phone = $1', [r.digits])).toEqual([]);
  });
  it('the timer refuses a caller without the cron secret', async () => {
    const res = await cronGet(new NextRequest(`${BASE}/api/cron/rider-dispatch`));
    expect(res.status).toBe(401);
  });
});

describe('invite and shifts (F9–F14, F49/F50)', () => {
  it('RIDER JOIN joins (S-W45, from the shop); On duty starts a shift here; Off duty ends it', async () => {
    const s = await shop();
    m.sent = [];
    const r = await rider(s);
    const joined = sentTo(r.digits).find(x => x.msg.body === RIDER_WA.joined('Mama Put'));
    expect(joined?.bound).toBe(s.id);
    const [link] = await q('SELECT rider_status FROM public.business_staff WHERE id = $1', [r.staffId]);
    expect(link.rider_status).toBe('active');

    expect(await inbound(r.digits, 'On duty')).toBe(true);
    expect(sentTo(r.digits).some(x => x.msg.body === RIDER_WA.onDutyOne('Mama Put'))).toBe(true);
    const shifts = await q('SELECT channel_id, ended_at FROM public.rider_shifts WHERE rider_phone = $1 AND business_id = $2', [r.digits, s.id]);
    expect(shifts).toEqual([{ channel_id: CH, ended_at: null }]);

    expect(await inbound(r.digits, 'Off duty')).toBe(true);
    const [ended] = await q('SELECT ended_at, end_reason FROM public.rider_shifts WHERE rider_phone = $1 AND business_id = $2', [r.digits, s.id]);
    expect(ended.end_reason).toBe('off_duty');
    expect(ended.ended_at).not.toBeNull();
  });
  it('a used join code is refused; a stranger saying On duty is left to the bot', async () => {
    const s = await shop();
    const r = await rider(s);
    const other = phone();
    m.sent = [];
    expect(await inbound(other, `RIDER JOIN ${r.code}`)).toBe(true);
    expect(sentTo(other).map(x => x.msg.text)).toEqual([RIDER_WA.inviteExpired]);
    expect(await inbound(phone(), 'On duty')).toBe(false);
  });
});

describe('the delivery journey', () => {
  it('offer → accept → pickup code → hand-over → on the way → delivered, with customer updates', async () => {
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    await openWindow(o.customer);
    // The offer carries the offer's Accept / Decline ids, sent as a counted service message from the shop.
    const [offerRow] = await q('SELECT offer_token, status FROM public.delivery_offers WHERE job_id = $1', [o.jobId]);
    expect(o.offer.msg.buttons.map((b: Row) => b.id)).toEqual([jobButton(offerRow.offer_token, 'accept'), jobButton(offerRow.offer_token, 'decline')]);
    expect(o.offer.msg.messageCategory).toBe('service');
    expect(o.offer.msg.billingPurpose).toBeUndefined();
    expect(o.offer.bound).toBe(s.id);

    // F34: a tap answering a different message changes nothing.
    m.sent = [];
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', 'wamid.not-the-offer')).toBe(true);
    expect((await job(o.orderId)).status).toBe('offered');
    // F36: the id typed as text is not a tap.
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'text')).toBe(false);
    expect((await job(o.orderId)).status).toBe('offered');

    // Accept on the offer message itself.
    m.sent = [];
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id)).toBe(true);
    await drain();
    expect((await job(o.orderId)).status).toBe('accepted');
    const [sec] = await q('SELECT pickup_code, delivery_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    const jobMsg = sentTo(r.digits).find(x => String(x.msg.body ?? x.msg.text).includes('Job accepted'));
    expect(String(jobMsg!.msg.body ?? jobMsg!.msg.text)).toContain(sec.pickup_code);
    const acceptedMsg = sentTo(o.customer).find(x => x.msg.body === CUSTOMER_WA.accepted(o.ref, 'Mama Put'));
    expect(acceptedMsg?.msg.billingPurpose).toBe('delivery_update');
    // F71 in slice C (coordinator, sequencing only): Accepted shows exactly [Track] [All good 👍]; no Message shop.
    const [{ customer_token: tok }] = await q('SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    expect(acceptedMsg?.msg.buttons).toEqual([{ id: customerButton(tok, 'track'), title: CUSTOMER_WA.buttons.track },
      { id: customerButton(tok, 'all_good'), title: CUSTOMER_WA.buttons.allGood }]);

    // Hand-over (slice B route) drains at once: picked up to the rider, on the way (with the delivery code) to the customer.
    as(s.owner);
    m.sent = [];
    const j1 = await job(o.orderId);
    const ho = await json(await handoverPost(send('POST', '/api/handover', { businessId: s.id, jobId: o.jobId, riderStaffId: r.staffId, version: j1.version, code: sec.pickup_code })));
    expect(ho.body.ok, JSON.stringify(ho.body)).toBe(true);
    expect(sentTo(r.digits).some(x => (x.msg.text ?? x.msg.body) === pickedUp12Road(o.ref))).toBe(true);
    const [sec2] = await q('SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    const onTheWay = sentTo(o.customer).find(x => String(x.msg.body ?? x.msg.text ?? '').includes(sec2.delivery_code));
    expect(onTheWay?.msg.billingPurpose).toBe('delivery_update');
    // Picked up / on the way (window open) shows exactly [Track] [All good 👍] too.
    expect(onTheWay?.msg.buttons).toEqual([{ id: customerButton(tok, 'track'), title: CUSTOMER_WA.buttons.track },
      { id: customerButton(tok, 'all_good'), title: CUSTOMER_WA.buttons.allGood }]);

    // Delivered tap on the picked-up message → code prompt; the customer's code → delivered.
    const pickedMsg = sentTo(r.digits).find(x => (x.msg.text ?? x.msg.body) === pickedUp12Road(o.ref))!;
    m.sent = [];
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'delivered'), 'button', pickedMsg.id)).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toContain(RIDER_WA.askCode(o.ref));
    expect(await inbound(r.digits, sec2.delivery_code)).toBe(true);
    await drain();
    expect((await job(o.orderId)).status).toBe('delivered');
    const [ord] = await q('SELECT status FROM public.orders WHERE id = $1', [o.orderId]);
    expect(ord.status).toBe('delivered');
    expect(sentTo(r.digits).some(x => x.msg.body === RIDER_WA.delivered(o.ref))).toBe(true);
    expect(sentTo(o.customer).every(x => x.msg.billingPurpose === 'delivery_update')).toBe(true);
    expect(sentTo(o.customer).length).toBeGreaterThan(0);
  });

  it('offer content (Owner 2026-12-10): areas before Accept; map links, note, first name and the item photo after it', async () => {
    const s = await shop();
    await q(`UPDATE public.businesses SET neighborhood = 'Yaba', city = 'Lagos', address = '12 Herbert Macaulay Way, Yaba' WHERE id = $1`, [s.id]);
    const r = await rider(s);
    expect(await inbound(r.digits, 'On duty')).toBe(true);
    const o = await order(s);
    await q(`UPDATE public.profiles SET first_name = 'Ada Grace', last_name = 'Obi' WHERE id = $1`, [s.owner.id]);
    await q(`UPDATE public.orders SET delivery_address = '5 Admiralty Way, Lekki Phase 1, Lagos', delivery_zone_name = 'Island',
      notes = 'Gate code 1234, call on arrival' WHERE id = $1`, [o.orderId]);
    const [rice, drink] = [randomUUID(), randomUUID()];
    await q(`INSERT INTO public.products (id, business_id, name, price, image_url) VALUES
      ($1, $3, 'Jollof rice', 3000, 'https://cdn.example.test/rice.jpg'), ($2, $3, 'Chapman', 500, 'https://cdn.example.test/chapman.jpg')`, [rice, drink, s.id]);
    await q(`INSERT INTO public.order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, 2, 3000), ($1, $3, 3, 500)`, [o.orderId, rice, drink]);
    as(s.owner);
    const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'resend' }), ctx(o.orderId)));
    expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
    await drain();
    const offer = sentTo(r.digits).find(x => x.via === 'buttons' && String(x.msg.body).startsWith('🛵 *New delivery job'))!;
    const offerBody = String(offer.msg.body);
    expect(offerBody).toContain('📍 Pick up: Yaba, Lagos\n🏠 Drop off: Lagos (Island)\n🛍️ Items: 5\n');
    // Before Accept: no house number, no customer name or phone, no note.
    for (const hidden of ['12 Herbert', 'Admiralty', 'Gate code', o.customer, 'Ada']) expect(offerBody).not.toContain(hidden);

    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [resend.body.job_id]);
    m.sent = [];
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', offer.id)).toBe(true);
    await drain();
    const mine = sentTo(r.digits);
    const jobIdx = mine.findIndex(x => String(x.msg.body ?? '').includes('Job accepted'));
    const body = String(mine[jobIdx].msg.body);
    expect(body).toContain('📍 Pick up: 12 Herbert Macaulay Way, Yaba\n🗺️ https://www.google.com/maps/search/?api=1&query=12%20Herbert%20Macaulay%20Way%2C%20Yaba\n\n');
    expect(body).toContain('🏠 Drop off: 5 Admiralty Way, Lekki Phase 1, Lagos\n🗺️ https://www.google.com/maps/search/?api=1&query=5%20Admiralty%20Way%2C%20Lekki%20Phase%201%2C%20Lagos\n\n');
    expect(body).toContain(`👤 Ada · +${o.customer}\n`);
    expect(body).not.toContain('Obi');
    expect(body).toContain('📝 Note: Gate code 1234, call on arrival\n');
    // The main item (2 × 3000 beats 3 × 500) goes as one photo right after the job message.
    const photos = mine.filter(x => x.via === 'image');
    expect(photos).toHaveLength(1);
    expect(mine.indexOf(photos[0])).toBe(jobIdx + 1);
    expect(photos[0].msg).toMatchObject({ imageUrl: 'https://cdn.example.test/rice.jpg', caption: '🖼️ 2 × Jollof rice', messageCategory: 'service' });
  });

  it('M614 (Owner 2026-12-11): the offer and the job carry the package line from the products\' current size and weight', async () => {
    const s = await shop();
    const r = await rider(s);
    expect(await inbound(r.digits, 'On duty')).toBe(true);
    const o = await order(s);
    const [rice, drink] = [randomUUID(), randomUUID()];
    await q(`INSERT INTO public.products (id, business_id, name, price, package_size, weight_grams) VALUES
      ($1, $3, 'Rice tray', 3000, 'medium', 1500), ($2, $3, 'Chapman', 500, 'small', 500)`, [rice, drink, s.id]);
    await q(`INSERT INTO public.order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, 2, 3000), ($1, $3, 3, 500)`, [o.orderId, rice, drink]);
    as(s.owner);
    const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'resend' }), ctx(o.orderId)));
    expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
    await drain();
    const offer = sentTo(r.digits).find(x => x.via === 'buttons' && String(x.msg.body).startsWith('🛵 *New delivery job'))!;
    expect(String(offer.msg.body)).toContain('🛍️ Items: 5\n📦 Medium · 4.5 kg\n⏰');
    // F10: a product changed after the order shows on the next message for that order.
    await q(`UPDATE public.products SET package_size = 'large' WHERE id = $1`, [drink]);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [resend.body.job_id]);
    m.sent = [];
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', offer.id)).toBe(true);
    await drain();
    const job = sentTo(r.digits).find(x => String(x.msg.body ?? '').includes('Job accepted'))!;
    expect(String(job.msg.body)).toMatch(/🛍️ [^\n]+\n📦 Large · 4\.5 kg\n/);
  });

  it('M614 F16: translated for the rider, the size word changes and the kg figure (number and unit) is kept as is', async () => {
    // Stand-in translator: like the real one, protected values are masked first; everything else is "translated" (upper case).
    m.translate = (text, protect) => {
      const kept: string[] = [];
      let masked = text;
      for (const p of protect) masked = masked.split(p).join(`\u0000${kept.push(p) - 1}\u0000`);
      return masked.toUpperCase().replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
    };
    try {
      const s = await shop();
      const r = await rider(s);
      expect(await inbound(r.digits, 'On duty')).toBe(true);
      const o = await order(s);
      const rice = randomUUID();
      await q(`INSERT INTO public.products (id, business_id, name, price, package_size, weight_grams) VALUES ($1, $2, 'Rice tray', 3000, 'medium', 4500)`, [rice, s.id]);
      await q(`INSERT INTO public.order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 3000)`, [o.orderId, rice]);
      as(s.owner);
      const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'resend' }), ctx(o.orderId)));
      expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
      await drain();
      const offer = sentTo(r.digits).find(x => x.via === 'buttons' && String(x.msg.body).startsWith('🛵 *NEW DELIVERY JOB'))!;
      expect(String(offer.msg.body)).toContain('\n📦 MEDIUM · 4.5 kg\n');
      const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [resend.body.job_id]);
      m.sent = [];
      expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', offer.id)).toBe(true);
      await drain();
      const job = sentTo(r.digits).find(x => String(x.msg.body ?? '').includes('JOB ACCEPTED'))!;
      expect(String(job.msg.body)).toContain('\n📦 MEDIUM · 4.5 kg');
    } finally { m.translate = null; }
  });

  it('a translation longer than the 1,024-character button body sends the English job text, pickup code included', async () => {
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [o.jobId]);
    m.longTranslation = true;
    try {
      m.sent = [];
      expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id)).toBe(true);
      await drain();
    } finally { m.longTranslation = false; }
    const [sec] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    const job = sentTo(r.digits).find(x => String(x.msg.body ?? '').includes('Job accepted'))!;
    const body = String(job.msg.body);
    expect(body.length).toBeLessThanOrEqual(1024);
    expect(body).not.toContain('ọọọ');
    expect(body).toContain(`🔑 Your pickup code: *${sec.pickup_code}*`);
  });

  it('on the way goes as the approved template when the customer\'s window is closed', async () => {
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [o.jobId]);
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id)).toBe(true);
    await drain();
    // Window closed: no accepted text to the customer.
    expect(sentTo(o.customer)).toEqual([]);
    const [sec] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    as(s.owner);
    const j1 = await job(o.orderId);
    expect((await json(await handoverPost(send('POST', '/api/handover', { businessId: s.id, jobId: o.jobId, riderStaffId: r.staffId, version: j1.version, code: sec.pickup_code })))).body.ok).toBe(true);
    const tpl = sentTo(o.customer).find(x => x.via === 'template');
    const [sec2] = await q('SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    expect(tpl?.msg.templateName).toBe('delivery_on_the_way');
    expect(tpl?.msg.templateParams).toEqual([o.ref, 'Mama Put', 'Tunde', sec2.delivery_code]);
    expect(tpl?.msg.billingPurpose).toBe('delivery_update');
  });

  it('sends an approved status-only notice once, and reveals the current code only to the verified buyer Track tap', async () => {
    m.statusTemplateApproved = true;
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    const buyer = await user(undefined, o.customer);
    await q('UPDATE public.orders SET user_id=$2 WHERE id=$1', [o.orderId,buyer.id]);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id=$1',[o.jobId]);
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id)).toBe(true);
    await drain();
    const [secret] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id=$1',[o.jobId]);
    as(s.owner);
    const j = await job(o.orderId);
    let observedFence = false;
    m.onSend = async () => {
      if (m.sent.at(-1)?.msg.templateName !== 'delivery_status_track_v1') return;
      const [row] = await q('SELECT done_at,customer_dispatch_attempt_id,customer_dispatch_scope_sha256,last_error FROM public.delivery_outbox WHERE job_id=$1 AND kind=$2',[o.jobId,'customer_on_the_way']);
      expect(row.done_at).toBeTruthy();
      expect(row.customer_dispatch_attempt_id).toBeTruthy();
      expect(row.customer_dispatch_scope_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.last_error).toBe('dispatch_outcome_indeterminate');
      observedFence = true;
    };
    expect((await json(await handoverPost(send('POST','/api/handover',{businessId:s.id,jobId:o.jobId,riderStaffId:r.staffId,version:j.version,code:secret.pickup_code})))).body.ok).toBe(true);
    m.onSend = null;
    const [live] = await q('SELECT delivery_code,customer_token FROM public.delivery_job_secrets WHERE job_id=$1',[o.jobId]);
    const notices = sentTo(o.customer).filter(x => x.msg.templateName==='delivery_status_track_v1');
    expect(notices).toHaveLength(1);
    expect(observedFence).toBe(true);
    expect(notices[0].msg.templateParams).toEqual([o.ref,'Mama Put','Tunde']);
    const [fenced] = await q('SELECT id,last_error FROM public.delivery_outbox WHERE job_id=$1 AND kind=$2',[o.jobId,'customer_on_the_way']);
    expect(fenced.last_error).toBe('accepted');
    await drain();
    expect(sentTo(o.customer).filter(x => x.msg.templateName==='delivery_status_track_v1')).toHaveLength(1);
    // The original accepted, correctly quoted message alone does not suffice for a new code.
    m.sent = [];
    const action = customerButton(live.customer_token,'track');
    expect(await inbound(o.customer,action,'button',notices[0].id)).toBe(true);
    expect(sentTo(o.customer).some(x=>String(x.msg.text).includes(live.delivery_code))).toBe(false);
    await q(`UPDATE public.delivery_jobs SET last_track_reply_at=now()-interval '3 minutes' WHERE id=$1`,[o.jobId]);
    const inboundMessageId = `wamid.track.${randomUUID()}`;
    await q('INSERT INTO public.whatsapp_inbound_receipts(channel_id,message_id,sender_phone,provider_timestamp) VALUES($1,$2,$3,now())',[CH,inboundMessageId,o.customer]);
    const passedToTranslator: string[] = [];
    m.customerTranslate = (text,protect) => { passedToTranslator.push(text,...protect); return text; };
    await handleRiderDispatchInbound({ supabase:db as never,sender:sender() as never,from:o.customer,text:action,messageType:'button',channel:CHANNEL as never,
      tappedMessageId:notices[0].id,inboundMessageId });
    expect(sentTo(o.customer).some(x=>String(x.msg.text).includes(live.delivery_code))).toBe(true);
    expect(passedToTranslator.join(' ')).not.toContain(live.delivery_code);
    // A reclaimed copy of the same signed Track receipt must not disclose twice.
    await q(`UPDATE public.delivery_jobs SET last_track_reply_at=now()-interval '3 minutes' WHERE id=$1`,[o.jobId]);
    await handleRiderDispatchInbound({supabase:db as never,sender:sender() as never,from:o.customer,text:action,messageType:'button',channel:CHANNEL as never,tappedMessageId:notices[0].id,inboundMessageId});
    expect(sentTo(o.customer).filter(x=>String(x.msg.text).includes(live.delivery_code))).toHaveLength(1);
    // Suspension after admission and a new pending STOP choice both deny fresh confidential emission.
    for (const reason of ['suspended','pending_stop'] as const) {
      const freshId=`wamid.track.${randomUUID()}`;
      await q(`UPDATE public.delivery_jobs SET last_track_reply_at=now()-interval '3 minutes' WHERE id=$1`,[o.jobId]);
      await q('INSERT INTO public.whatsapp_inbound_receipts(channel_id,message_id,sender_phone,provider_timestamp) VALUES($1,$2,$3,now())',[CH,freshId,o.customer]);
      m.beforeGuard=async msg=>{
        if(!msg.transactionRef?.startsWith('delivery-track:'))return;
        if(reason==='suspended')await q('UPDATE public.businesses SET messaging_suspended=true WHERE id=$1',[s.id]);
        else await q(`INSERT INTO public.bot_sessions(whatsapp_number,business_id,current_step,session_data,is_active,expires_at)
          VALUES($1,NULL,'select_business_suggestion',$2,true,now()+interval '1 hour')`,[o.customer,JSON.stringify({_inbound_channel_id:CH,_pending_stop_choice:null})]);
      };
      try {
        await handleRiderDispatchInbound({supabase:db as never,sender:sender() as never,from:o.customer,text:action,messageType:'button',channel:CHANNEL as never,tappedMessageId:notices[0].id,inboundMessageId:freshId});
        expect(sentTo(o.customer).filter(x=>String(x.msg.text).includes(live.delivery_code))).toHaveLength(1);
      } finally {
        m.beforeGuard=null;
        await q('UPDATE public.businesses SET messaging_suspended=false WHERE id=$1',[s.id]);
        await q('DELETE FROM public.bot_sessions WHERE whatsapp_number=$1 AND business_id IS NULL',[o.customer]);
      }
    }

    await expect(q('UPDATE public.delivery_outbox SET done_at=NULL WHERE id=$1',[fenced.id])).rejects.toThrow('fence is immutable');
    await expect(q('DELETE FROM public.delivery_outbox WHERE id=$1',[fenced.id])).rejects.toThrow('fence is immutable');
  });

  it('retains an indeterminate final fence after a lost provider response and never sends the notice again', async () => {
    m.statusTemplateApproved = true;
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id=$1',[o.jobId]);
    expect(await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id)).toBe(true);
    await drain();
    const [secret] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id=$1',[o.jobId]);
    as(s.owner);
    const j = await job(o.orderId);
    let dispatchProof:Row|null=null;
    const original=db.rpc.bind(db);
    const spy=vi.spyOn(db,'rpc').mockImplementation(async(name:unknown,args:unknown)=>{
      const result=await original(name,args);
      if(name==='svc_dispatch_customer_on_way_begin'&&result.data)dispatchProof={...(args as Row),fencedAt:result.data.fencedAt};
      return result;
    });
    m.onSend = async () => {
      if (m.sent.at(-1)?.msg.templateName === 'delivery_status_track_v1') throw new Error('synthetic lost response');
    };
    expect((await json(await handoverPost(send('POST','/api/handover',{businessId:s.id,jobId:o.jobId,riderStaffId:r.staffId,version:j.version,code:secret.pickup_code})))).body.ok).toBe(true);
    m.onSend = null;spy.mockRestore();
    const [fenced] = await q('SELECT done_at,last_error,attempts,customer_dispatch_attempt_id FROM public.delivery_outbox WHERE job_id=$1 AND kind=$2',[o.jobId,'customer_on_the_way']);
    expect(fenced.done_at).toBeTruthy();
    expect(fenced.last_error).toBe('dispatch_outcome_indeterminate');
    expect(fenced.attempts).toBe(1);
    expect(fenced.customer_dispatch_attempt_id).toBeTruthy();
    expect(dispatchProof).toBeTruthy();
    const proof=dispatchProof as unknown as Row;
    await q(`UPDATE public.message_send_attempts SET status='accepted',meta_message_id='wamid.',meta_accepted_at=now() WHERE id=$1`,[fenced.customer_dispatch_attempt_id]);
    expect((await db.rpc('svc_dispatch_customer_on_way_finish',{p_claim:proof.p_claim,p_scope:proof.p_scope,p_attempt:proof.p_attempt,p_fenced_at:proof.fencedAt,p_outcome:'accepted_reference_unavailable',p_wamid:'wamid.'})).data).toBe(false);
    await drain();
    expect(sentTo(o.customer).filter(x=>x.msg.templateName==='delivery_status_track_v1')).toHaveLength(1);
  });

  it('does not emit after the business becomes suspended while the dispatch fence is acknowledged', async () => {
    m.statusTemplateApproved=true;
    const s=await shop(),r=await rider(s),o=await offered(s,r);
    const [offerRow]=await q('SELECT offer_token FROM public.delivery_offers WHERE job_id=$1',[o.jobId]);
    expect(await inbound(r.digits,jobButton(offerRow.offer_token,'accept'),'button',o.offer.id)).toBe(true);
    await drain();
    const [secret]=await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id=$1',[o.jobId]);
    as(s.owner);const j=await job(o.orderId);
    const original=db.rpc.bind(db);
    const spy=vi.spyOn(db,'rpc').mockImplementation(async(name:unknown,args:unknown)=>{
      const result=await original(name,args);
      if(name==='svc_dispatch_customer_on_way_begin'&&result.data)await q('UPDATE public.businesses SET messaging_suspended=true WHERE id=$1',[s.id]);
      return result;
    });
    try {
      expect((await json(await handoverPost(send('POST','/api/handover',{businessId:s.id,jobId:o.jobId,riderStaffId:r.staffId,version:j.version,code:secret.pickup_code})))).body.ok).toBe(true);
      expect(sentTo(o.customer).filter(x=>x.msg.templateName==='delivery_status_track_v1')).toHaveLength(0);
      const [row]=await q('SELECT done_at,last_error,customer_dispatch_attempt_id FROM public.delivery_outbox WHERE job_id=$1 AND kind=$2',[o.jobId,'customer_on_the_way']);
      expect(row.done_at).toBeTruthy();expect(row.last_error).toBe('known_no_emission');expect(row.customer_dispatch_attempt_id).toBeTruthy();
    } finally {spy.mockRestore();await q('UPDATE public.businesses SET messaging_suspended=false WHERE id=$1',[s.id]);}
  });

  it('F44: four digits while a card PIN step is open stay with that step; the job is unchanged', async () => {
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [o.jobId]);
    await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id);
    await drain();
    const [sec] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    as(s.owner);
    const j1 = await job(o.orderId);
    await handoverPost(send('POST', '/api/handover', { businessId: s.id, jobId: o.jobId, riderStaffId: r.staffId, version: j1.version, code: sec.pickup_code }));
    const picked = sentTo(r.digits).find(x => (x.msg.text ?? x.msg.body) === pickedUp12Road(o.ref))!;
    await inbound(r.digits, jobButton(offerRow.offer_token, 'delivered'), 'button', picked.id);
    expect((await job(o.orderId)).status).toBe('awaiting_code');
    await q(`INSERT INTO public.bot_sessions (whatsapp_number, business_id, current_step, session_data, is_active)
      VALUES ($1, $2, 'verify_card_pin', '{}'::jsonb, true)`, [r.digits, s.id]);
    const [sec2] = await q('SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    expect(await inbound(r.digits, sec2.delivery_code)).toBe(false);
    expect((await job(o.orderId)).status).toBe('awaiting_code');
    await q('DELETE FROM public.bot_sessions WHERE whatsapp_number = $1', [r.digits]);
  });

  it('F71: Track answers through the message it answers, once per two minutes', async () => {
    const s = await shop();
    const r = await rider(s);
    const o = await offered(s, r);
    await openWindow(o.customer);
    const [offerRow] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1', [o.jobId]);
    await inbound(r.digits, jobButton(offerRow.offer_token, 'accept'), 'button', o.offer.id);
    await drain();
    const accepted = sentTo(o.customer).find(x => x.msg.body === CUSTOMER_WA.accepted(o.ref, 'Mama Put'))!;
    const [{ customer_token: token }] = await q('SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1', [o.jobId]);
    m.sent = [];
    // Through another message: not answered (invalid-button reply from Waaiio).
    expect(await inbound(o.customer, customerButton(token, 'track'), 'button', 'wamid.elsewhere')).toBe(true);
    expect(sentTo(o.customer).map(x => x.via)).toEqual(['platform_text']);
    m.sent = [];
    expect(await inbound(o.customer, customerButton(token, 'track'), 'button', accepted.id)).toBe(true);
    expect(await inbound(o.customer, customerButton(token, 'track'), 'button', accepted.id)).toBe(true);
    const replies = sentTo(o.customer).filter(x => x.via === 'text');
    expect(replies).toHaveLength(1);
    expect(replies[0].msg.billingPurpose).toBe('delivery_update');
    const [j] = await q('SELECT track_replies FROM public.delivery_jobs WHERE id = $1', [o.jobId]);
    expect(j.track_replies).toBe(1);
  });
});

describe('Ready through the bulk route (F39)', () => {
  it('an order that now has a live job gets no "ready for pickup" text; with dispatch off it does', async () => {
    const s = await shop();
    const a = await order(s, 'processing');
    as(s.owner);
    m.sent = [];
    const res = await json(await bulkStatus(send('POST', '/api/orders/bulk-update-status', { businessId: s.id, orderIds: [a.orderId], status: 'ready' })));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.notified).toBe(0);
    expect(['scheduled', 'searching', 'offered', 'no_rider']).toContain((await job(a.orderId))?.status ?? 'none');
    expect(sentTo(a.customer).some(x => String(x.msg.text ?? '').includes('ready for pickup'))).toBe(false);

    await setSwitch(false);
    const b = await order(s, 'processing');
    m.sent = [];
    const off = await json(await bulkStatus(send('POST', '/api/orders/bulk-update-status', { businessId: s.id, orderIds: [b.orderId], status: 'ready' })));
    expect(off.body.notified).toBe(1);
    expect(sentTo(b.customer).some(x => String(x.msg.text ?? '').includes('ready for pickup'))).toBe(true);
  });
});

describe('ADD RIDER by WhatsApp (F48)', () => {
  it('the owner adds a rider by name and phone; the invite goes out; anyone else is left to the bot', async () => {
    const ownerDigits = phone();
    const s = await shop(`+${ownerDigits}`);
    m.sent = [];
    expect(await inbound(phone(), 'ADD RIDER')).toBe(false);
    expect(await inbound(ownerDigits, 'ADD RIDER')).toBe(true);
    expect(sentTo(ownerDigits).map(x => x.msg.text)).toEqual([OWNER_WA.askName]);
    expect(await inbound(ownerDigits, 'Kemi Ade')).toBe(true);
    expect(sentTo(ownerDigits).map(x => x.msg.text)).toContain(OWNER_WA.askPhone('Kemi Ade'));
    const riderDigits = phone();
    m.sent = [];
    expect(await inbound(ownerDigits, `+${riderDigits}`)).toBe(true);
    const added = sentTo(ownerDigits).find(x => String(x.msg.body ?? '').startsWith('✅ Kemi Ade added.'));
    expect(added, JSON.stringify(m.sent)).toBeTruthy();
    const [staff] = await q('SELECT name, rider_status FROM public.business_staff WHERE business_id = $1 AND rider_phone = $2 AND is_rider', [s.id, riderDigits]);
    expect(staff).toEqual({ name: 'Kemi Ade', rider_status: 'invited' });
    const invite = sentTo(riderDigits).find(x => x.via === 'template');
    expect(invite?.msg.templateName).toBe('rider_invite');
    expect(invite?.msg.quickReplyPayloads).toHaveLength(3);
  });
});

describe('STOP from a rider (F17)', () => {
  it('on a shared number: off duty everywhere here, then the S-W52 shop list; picking a shop leaves it', async () => {
    const s = await shop();
    const r = await rider(s);
    expect(await inbound(r.digits, 'On duty')).toBe(true);
    m.sent = [];
    const shared = { id: CH, channel_type: 'shared', business_id: null };
    await riderAfterStop({ supabase: db as never, sender: sender() as never, from: r.digits, channel: shared as never });
    const list = sentTo(r.digits).find(x => x.via === 'platform_list');
    expect(list?.msg.body).toBe(RIDER_WA.stopList);
    const [shift] = await q('SELECT ended_at FROM public.rider_shifts WHERE rider_phone = $1 AND business_id = $2', [r.digits, s.id]);
    expect(shift.ended_at).not.toBeNull();
    expect(await inbound(r.digits, stopShop(s.id), 'list', null, shared)).toBe(true);
    const [link] = await q('SELECT rider_status FROM public.business_staff WHERE id = $1', [r.staffId]);
    expect(link.rider_status).toBe('left');
  });
});

describe('shop alerts (F80/S16 fallback, Q21)', () => {
  it('a shop_* outbox row never attempts a WhatsApp send in slice C: dashboard only', async () => {
    const s = await shop();
    const o = await order(s);
    await db.rpc('svc_dispatch_reconcile', { p_order_id: o.orderId });
    const rows = await q(`SELECT * FROM public.delivery_outbox WHERE business_id = $1 AND kind LIKE 'shop\\_%' AND done_at IS NULL`, [s.id]);
    expect(rows.length, 'a no-rider order queues a shop alert').toBeGreaterThan(0);
    let resolved = 0;
    const resolver = { resolveByBusinessId: async () => { resolved += 1; throw new Error('no send expected'); } };
    m.sent = [];
    for (const row of rows) {
      expect(await processRow(db as never, resolver as never, row as never)).toEqual({ done: true, note: 'dashboard_only' });
    }
    // Drained for real too: completed, nothing sent, the channel never looked up.
    await drain();
    expect(resolved).toBe(0);
    expect(m.sent).toEqual([]);
    const left = await q(`SELECT 1 FROM public.delivery_outbox WHERE business_id = $1 AND kind LIKE 'shop\\_%' AND done_at IS NULL`, [s.id]);
    expect(left).toEqual([]);
    // The reason is kept on the done row (app-side, no migration).
    const notes = await q(`SELECT DISTINCT last_error FROM public.delivery_outbox WHERE business_id = $1 AND kind LIKE 'shop\\_%'`, [s.id]);
    expect(notes).toEqual([{ last_error: 'dashboard_only' }]);
  });
});

describe('the timer', () => {
  it('runs while on: ticks due jobs and drains the outbox', async () => {
    const s = await shop();
    const r = await rider(s);
    expect(await inbound(r.digits, 'On duty')).toBe(true);
    const o = await order(s);
    await db.rpc('svc_dispatch_reconcile', { p_order_id: o.orderId });
    m.sent = [];
    const res = await json(await cronGet(new NextRequest(`${BASE}/api/cron/rider-dispatch`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } })));
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(sentTo(r.digits).some(x => String(x.msg.body ?? '').includes(o.ref))).toBe(true);
  });
});

describe('the outbox sends each row once (S8)', () => {
  /** n rider_link_paused rows of one shop, each to its own number (each renders to one text message). */
  async function rows(s: { id: string }, n: number) {
    // Each test counts exactly its own rows: whatever is still pending (the set-up's own rows, earlier tests'
    // leftovers) is closed first (disposable database).
    await q(`UPDATE public.delivery_outbox SET done_at = now() WHERE done_at IS NULL`);
    const out: Array<{ id: number; to: string }> = [];
    for (let i = 0; i < n; i++) {
      const to = phone();
      const [x] = await q(`INSERT INTO public.delivery_outbox (business_id, kind, recipient_phone, step) VALUES ($1, 'rider_link_paused', $2, 's8') RETURNING id`, [s.id, to]);
      out.push({ id: Number(x.id), to });
    }
    return out;
  }
  const state = async (rs: Array<{ id: number }>) => {
    const got = await q(`SELECT id, attempts, done_at IS NOT NULL AS done, claimed_until FROM public.delivery_outbox WHERE id = ANY($1::bigint[])`, [rs.map(x => x.id)]);
    return new Map(got.map(x => [Number(x.id), x]));
  };
  const pausedTo = (to: string) => sentTo(to).filter(x => x.msg.text === RIDER_WA.paused('Mama Put')).length;

  it('the on-the-way lease cannot be settled by a stale worker even when the released attempt number is reused', async () => {
    const s=await shop();
    const r=await rider(s);
    const o=await offered(s,r);
    await q('UPDATE public.delivery_outbox SET done_at=now() WHERE done_at IS NULL');
    const [row]=await q(`INSERT INTO public.delivery_outbox(business_id,order_id,job_id,kind,step) VALUES($1,$2,$3,'customer_on_the_way','lease-test') RETURNING id`,[s.id,o.orderId,o.jobId]);
    const first=(await db.rpc('svc_dispatch_outbox_claim',{p_limit:10,p_lease_seconds:60})).data.find((x:Row)=>x.id===Number(row.id));
    expect(first.attempts).toBe(1);
    expect(await releaseRow(db as never,first)).toBe(true);
    const next=(await db.rpc('svc_dispatch_outbox_claim',{p_limit:10,p_lease_seconds:60})).data.find((x:Row)=>x.id===Number(row.id));
    expect(next.attempts).toBe(1);
    expect(next.claimed_until).not.toBe(first.claimed_until);
    expect(await releaseRow(db as never,first)).toBe(false);
    expect(await completeRow(db as never,first,{done:true})).toBe(false);
    expect(await completeRow(db as never,first,{done:false,error:'synthetic_retry'})).toBe(false);
    expect(await completeRow(db as never,next,{done:true,note:'synthetic_skip'})).toBe(true);
    const [closed]=await q('SELECT done_at,last_error FROM public.delivery_outbox WHERE id=$1',[row.id]);
    expect(closed.done_at).toBeTruthy();expect(closed.last_error).toBe('synthetic_skip');
    await expect(q(`INSERT INTO public.delivery_outbox(business_id,order_id,job_id,kind,step,done_at,customer_dispatch_attempt_id,customer_dispatch_scope_sha256) VALUES($1,$2,$3,'customer_on_the_way','direct-marker',now(),$4,$5)`,[s.id,o.orderId,o.jobId,randomUUID(),'a'.repeat(64)])).rejects.toThrow('provenance requires');
  });

  it('closes a fifth expired unfenced on-the-way claim as unproven without another send', async () => {
    const s=await shop();const r=await rider(s);const o=await offered(s,r);
    await q('UPDATE public.delivery_outbox SET done_at=now() WHERE done_at IS NULL');
    const [row]=await q(`INSERT INTO public.delivery_outbox(business_id,order_id,job_id,kind,step,attempts,claimed_until) VALUES($1,$2,$3,'customer_on_the_way','expired-test',5,now()-interval '1 minute') RETURNING id`,[s.id,o.orderId,o.jobId]);
    m.sent=[];
    await drain();
    const [closed]=await q('SELECT done_at,last_error,attempts,customer_dispatch_attempt_id FROM public.delivery_outbox WHERE id=$1',[row.id]);
    expect(closed.done_at).toBeTruthy();expect(closed.last_error).toBe('dispatch_unproven_exhausted');
    expect(closed.attempts).toBe(5);expect(closed.customer_dispatch_attempt_id).toBeNull();expect(m.sent).toHaveLength(0);
  });

  it('a route drain, a second drain and the cron at the same time: every row sent once and done', async () => {
    const s = await shop();
    const rs = await rows(s, 24);
    m.sent = [];
    const cron = cronGet(new NextRequest(`${BASE}/api/cron/rider-dispatch`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    await Promise.all([
      drainDispatchOutbox(db as never, { limit: 5, budgetMs: 30_000 }),
      drainDispatchOutbox(db as never, { limit: 3, budgetMs: 30_000 }),
      cron,
      drainDispatchOutbox(db as never, { limit: 7, budgetMs: 30_000 }),
    ]);
    await drain(); // anything a runner gave back
    expect(rs.map(x => pausedTo(x.to))).toEqual(rs.map(() => 1));
    const after = await state(rs);
    expect(rs.every(x => after.get(x.id)!.done)).toBe(true);
  });

  it('a runner that outlived its lease sends nothing more and cannot complete rows another runner took', async () => {
    const s = await shop();
    const rs = await rows(s, 3);
    m.sent = [];
    let b: Awaited<ReturnType<typeof drainDispatchOutbox>> | null = null;
    let first = '';
    const realNow = Date.now.bind(Date);
    // While runner A sends its first row: 61 s pass for A, and the leases of A's other two rows run out in
    // the database; runner B takes and sends those two.
    m.onSend = async () => {
      m.onSend = null;
      first = m.sent[m.sent.length - 1].msg.to;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
      await q(`UPDATE public.delivery_outbox SET claimed_until = now() - interval '1 second' WHERE id = ANY($1::bigint[])`,
        [rs.filter(x => x.to !== first).map(x => x.id)]);
      b = await drainDispatchOutbox(db as never, { limit: 50, budgetMs: 30_000 });
    };
    const a = await drainDispatchOutbox(db as never, { limit: 3, budgetMs: 30_000 });
    vi.restoreAllMocks();
    expect(a).toEqual({ claimed: 3, done: 1, retried: 0, released: 0 });
    expect(b).toEqual({ claimed: 2, done: 2, retried: 0, released: 0 });
    expect(rs.map(x => pausedTo(x.to))).toEqual([1, 1, 1]);
    const after = await state(rs);
    for (const x of rs) {
      // A's own row: its claim (attempts 1) completed. The others: B's claims (attempts 2) stand; A neither
      // released nor completed them.
      expect(after.get(x.id)).toMatchObject({ done: true, attempts: x.to === first ? 1 : 2 });
    }
  });

  it('a runner whose lease is nearly over gives its unstarted rows back without using an attempt', async () => {
    const s = await shop();
    const rs = await rows(s, 3);
    m.sent = [];
    let first = '';
    const realNow = Date.now.bind(Date);
    m.onSend = async () => {
      m.onSend = null;
      first = m.sent[m.sent.length - 1].msg.to;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000);
    };
    const a = await drainDispatchOutbox(db as never, { limit: 3, budgetMs: 30_000 });
    vi.restoreAllMocks();
    expect(a).toEqual({ claimed: 3, done: 1, retried: 0, released: 2 });
    const mid = await state(rs);
    for (const x of rs) {
      if (x.to === first) expect(mid.get(x.id)).toMatchObject({ done: true, attempts: 1 });
      else expect(mid.get(x.id)).toMatchObject({ done: false, attempts: 0, claimed_until: null });
    }
    await drain();
    expect(rs.map(x => pausedTo(x.to))).toEqual([1, 1, 1]);
  });

  it('completion is fenced by the claim: a stale claim changes nothing; the current one completes', async () => {
    const s = await shop();
    const [{ id }] = await rows(s, 1);
    const claim = async () => (await db.rpc('svc_dispatch_outbox_claim', { p_limit: 500, p_lease_seconds: 60 })).data as Row[];
    const first = (await claim()).find(x => Number(x.id) === id)!;
    expect(first.attempts).toBe(1);
    await q(`UPDATE public.delivery_outbox SET claimed_until = now() - interval '1 second' WHERE id = $1`, [id]);
    const second = (await claim()).find(x => Number(x.id) === id)!;
    expect(second.attempts).toBe(2);
    expect(await completeRow(db as never, first as never, { done: true })).toBe(false);
    expect(await completeRow(db as never, first as never, { done: false, error: 'send_failed' })).toBe(false);
    let row = (await state([{ id }])).get(id)!;
    expect(row.done).toBe(false);
    expect(row.claimed_until).not.toBeNull();
    expect(await completeRow(db as never, second as never, { done: true })).toBe(true);
    row = (await state([{ id }])).get(id)!;
    expect(row.done).toBe(true);
    // Release the rest so the other tests' drains don't see this shop's rows.
    await q(`UPDATE public.delivery_outbox SET done_at = now() WHERE business_id = $1 AND done_at IS NULL`, [s.id]);
  });

  it('the drain itself does nothing while the switch is off, whoever calls it', async () => {
    const s = await shop();
    const rs = await rows(s, 2);
    await setSwitch(false);
    m.sent = [];
    expect(await drainDispatchOutbox(db as never, { limit: 50 })).toEqual({ claimed: 0, done: 0, retried: 0, released: 0 });
    expect(m.sent).toEqual([]);
    const off = await state(rs);
    expect(rs.map(x => [off.get(x.id)!.done, off.get(x.id)!.attempts])).toEqual([[false, 0], [false, 0]]);
    await setSwitch(true);
    await drain();
    expect(rs.map(x => pausedTo(x.to))).toEqual([1, 1]);
  });

  it('an offer whose message id cannot be stored is sent once, logged, and never sent again', async () => {
    const s = await shop();
    const r = await rider(s);
    expect(await inbound(r.digits, 'On duty')).toBe(true);
    const o = await order(s);
    as(s.owner);
    // Queue the offer without draining it: the route drains, so run reconcile directly instead.
    await db.rpc('svc_dispatch_reconcile', { p_order_id: o.orderId });
    m.sent = [];
    const failing = { ...db, rpc: async (name: string, args: Row) => name === 'svc_dispatch_record_send'
      ? { data: null, error: { message: 'record failed' } } : db.rpc(name, args) };
    await drainDispatchOutbox(failing as never, { limit: 100, budgetMs: 30_000 });
    const offers = () => sentTo(r.digits).filter(x => x.via === 'buttons' && String(x.msg.body).startsWith('🛵 *New delivery job'));
    expect(offers()).toHaveLength(1);
    const [offer] = await q(`SELECT o.meta_message_id, o.status FROM public.delivery_offers o JOIN public.delivery_jobs j ON j.id = o.job_id
      WHERE j.order_id = $1 AND o.rider_phone = $2`, [o.orderId, r.digits]);
    expect(offer).toEqual({ meta_message_id: null, status: 'offered' });
    const [row] = await q(`SELECT done_at IS NOT NULL AS done, last_error FROM public.delivery_outbox x JOIN public.delivery_jobs j ON j.id = x.job_id
      WHERE j.order_id = $1 AND x.kind = 'rider_offer'`, [o.orderId]);
    expect(row).toEqual({ done: true, last_error: 'ref_not_stored' });
    await drain();
    expect(offers()).toHaveLength(1);
  });

  it('a run whose own time budget is spent starts no more rows: the rest go back unspent (P2-1)', async () => {
    const s = await shop();
    const rs = await rows(s, 3);
    m.sent = [];
    let first = '';
    const realNow = Date.now.bind(Date);
    // The lease (60 s) has plenty left; only the caller's 5 s budget runs out during the first send.
    m.onSend = async () => {
      m.onSend = null;
      first = m.sent[m.sent.length - 1].msg.to;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 6_000);
    };
    const a = await drainDispatchOutbox(db as never, { limit: 3, budgetMs: 5_000, leaseSeconds: 60 });
    vi.restoreAllMocks();
    expect(a).toEqual({ claimed: 3, done: 1, retried: 0, released: 2 });
    const mid = await state(rs);
    for (const x of rs) {
      if (x.to === first) expect(mid.get(x.id)).toMatchObject({ done: true, attempts: 1 });
      else expect(mid.get(x.id)).toMatchObject({ done: false, attempts: 0, claimed_until: null });
    }
    await drain();
    expect(rs.map(x => pausedTo(x.to))).toEqual([1, 1, 1]);
  });

  it('the fifth failed send closes the row even when the offer cannot be marked failed (the offer then times out)', async () => {
    const s = await shop();
    const r = await rider(s);
    expect(await inbound(r.digits, 'On duty')).toBe(true);
    const o = await order(s);
    await db.rpc('svc_dispatch_reconcile', { p_order_id: o.orderId });
    // Only this offer is pending, on its last allowed attempt.
    await q(`UPDATE public.delivery_outbox SET done_at = now() WHERE done_at IS NULL AND NOT (kind = 'rider_offer'
      AND job_id = (SELECT id FROM public.delivery_jobs WHERE order_id = $1))`, [o.orderId]);
    await q(`UPDATE public.delivery_outbox SET attempts = 4 WHERE kind = 'rider_offer' AND job_id = (SELECT id FROM public.delivery_jobs WHERE order_id = $1)`, [o.orderId]);
    m.sent = [];
    m.onSend = async () => { throw new Error('meta down'); };
    let recordCalls = 0;
    const failing = { ...db, rpc: async (name: string, args: Row) => {
      if (name === 'svc_dispatch_record_send') { recordCalls += 1; return { data: null, error: { message: 'record failed' } }; }
      return db.rpc(name, args);
    } };
    expect(await drainDispatchOutbox(failing as never, { limit: 10, budgetMs: 30_000 })).toEqual({ claimed: 1, done: 0, retried: 1, released: 0 });
    m.onSend = null;
    expect(recordCalls, 'storing the failed offer was tried twice').toBe(2);
    const [row] = await q(`SELECT attempts, done_at IS NOT NULL AS done, last_error FROM public.delivery_outbox
      WHERE kind = 'rider_offer' AND job_id = (SELECT id FROM public.delivery_jobs WHERE order_id = $1)`, [o.orderId]);
    expect(row).toEqual({ attempts: 5, done: true, last_error: 'send_failed' });
    const [offer] = await q(`SELECT o.status FROM public.delivery_offers o JOIN public.delivery_jobs j ON j.id = o.job_id WHERE j.order_id = $1`, [o.orderId]);
    expect(offer.status, 'not marked failed: it waits for its timeout').toBe('offered');
    // Never sent again.
    m.sent = [];
    await drain();
    expect(sentTo(r.digits).filter(x => String(x.msg.body ?? '').startsWith('🛵 *New delivery job'))).toEqual([]);
  });
});

describe('rider multi-job on two shops\' own numbers (M613 §2.8: F28-F32, B5)', () => {
  it('on shop A\'s number nothing names shop B, its job, the rider\'s max or a count', async () => {
    const CH_B = randomUUID();
    const a = await shop();
    const b = await shop();
    await q(`UPDATE public.businesses SET name = 'Bola Kitchen' WHERE id = $1`, [b.id]);
    await q(`INSERT INTO public.whatsapp_channels (id, business_id, channel_type, phone_number, is_active, connection_status, country_code, connection_method)
      VALUES ($1, $2, 'dedicated', '+2348098765499', false, 'active', 'NG', 'embedded_signup')`, [CH_B, b.id]);
    m.channelFor[b.id] = CH_B;
    const A_CH = CHANNEL, B_CH = { id: CH_B, channel_type: 'dedicated', business_id: b.id };
    // One rider (one number) for both shops, each joined on its shop's number.
    const ra = await rider(a);
    as(b.owner);
    const add = await json(await ridersPost(send('POST', '/api/riders', { businessId: b.id, name: 'Tunde Bello', phone: `+${ra.digits}` })));
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect(await inbound(ra.digits, `RIDER JOIN ${String(add.body.inviteLink).split('/').pop()}`, 'text', null, B_CH)).toBe(true);
    const rbStaff = add.body.staffId as string;
    await q(`UPDATE public.riders SET max_jobs = 3 WHERE phone = $1`, [ra.digits]);
    // A job from each shop, given to the rider.
    const giveJob = async (s: { id: string; owner: { id: string } }, staffId: string) => {
      const o = await order(s);
      as(s.owner);
      const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'resend' }), ctx(o.orderId)));
      expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
      const j = await job(o.orderId);
      const give = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'give_to', jobId: j.id, version: j.version, staffId }), ctx(o.orderId)));
      expect(give.body.ok, JSON.stringify(give.body)).toBe(true);
      return o;
    };
    const oa = await giveJob(a, ra.staffId);
    const ob = await giveJob(b, rbStaff);
    const leaks = () => sentTo(ra.digits).map(x => String(x.msg.text ?? x.msg.body ?? ''))
      .filter(x => x.includes(ob.ref) || x.includes('Bola Kitchen') || /\b[23] jobs\b|limit is/.test(x));

    m.sent = [];
    expect(await inbound(ra.digits, 'My jobs', 'text', null, A_CH)).toBe(true);
    const mine = String(sentTo(ra.digits)[0].msg.text);
    expect(mine).toContain(`• Mama Put · ${oa.ref}`);
    expect(mine.endsWith(RIDER_WA.myJobsOnWaaiio)).toBe(true);
    expect(await inbound(ra.digits, 'Max jobs', 'text', null, A_CH)).toBe(true);
    expect(sentTo(ra.digits)[1].msg.text).toBe(RIDER_WA.maxJobsOnWaaiio);
    expect(await inbound(ra.digits, 'cancel', 'text', null, A_CH)).toBe(false);
    expect(sentTo(ra.digits)[2].msg.text).toBe(RIDER_WA.giveBack(oa.ref, 'Mama Put'));
    expect(await inbound(ra.digits, 'Off duty', 'text', null, A_CH)).toBe(true);
    expect(sentTo(ra.digits)[3].msg.text).toContain(RIDER_WA.keepJob(oa.ref));
    expect(leaks()).toEqual([]);
    expect((await q('SELECT max_jobs FROM public.riders WHERE phone = $1', [ra.digits]))[0].max_jobs).toBe(3); // no save on an own number

    // On shop B's number the same words name only B's job.
    m.sent = [];
    expect(await inbound(ra.digits, 'My jobs', 'text', null, B_CH)).toBe(true);
    const theirs = String(sentTo(ra.digits)[0].msg.text);
    expect(theirs).toContain(`• Bola Kitchen · ${ob.ref}`);
    expect(theirs).not.toContain(oa.ref);
  });
});
