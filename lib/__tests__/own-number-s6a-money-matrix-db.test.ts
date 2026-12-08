/**
 * Own number S6a, contract §4.2 money matrix, on a real PostgreSQL 17 with every migration applied:
 * the real `sendProactiveConfirmation` (claim, effect manifest, delivery attempts, post-completion with the
 * real sealed rule actions, finalize / terminate) for a shop that left its own number, next to a twin shop
 * that never left. Meta is stubbed at fetch, email at sendEmail, PDF rendering and storage are stubbed.
 *
 *   routes   merchant Stripe, merchant Paystack, Waaiio Stripe, Waaiio Paystack, direct transfer, saved card
 *   states   before leave (live number), in the pass, after the pass, key gone
 *   proves   payments, platform_fees and payout rows are the same as the never-left twin's, and unchanged by
 *            the confirmation; on the pass no rule message, template lookup or owner ping goes out on the
 *            left number (review B P1-1, real runSealedRuleActions); a second run sends nothing more;
 *            another shop's payment never uses this shop's left number.
 * FAILS, never skips, without its database. It must not share the database with another suite.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S6a money matrix');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { service: null as unknown, mails: [] as { to: string; subject: string }[] };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (e: unknown, c: unknown) => { if (process.env.DEBUG_S6A) console.log('FAILURE', e, c); } }));
vi.mock('@/lib/logger', () => {
  const log = (...a: unknown[]) => { if (process.env.DEBUG_S6A) console.log(...a); };
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = (ctx: unknown) => {
    const scoped = (...a: unknown[]) => log(...a, ctx);
    return { debug: scoped, info: scoped, warn: scoped, error: scoped, withContext: logger.withContext };
  };
  return { logger, generateRequestId: () => 'req' };
});
vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn((e: unknown) => { if (process.env.DEBUG_S6A) console.log('SENTRY', e); }),
  captureMessage: vi.fn(),
}));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: () => {}, recordFailure: () => {}, CircuitBreakerOpenError: class extends Error {} }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (mail: { to: string; subject: string }) => { m.mails.push(mail); return { success: true, id: `em-${randomUUID()}` }; },
}));
vi.mock('@/lib/admin-audit', () => ({
  logAdminAudit: async (e: { actorId: string | null; action: string; entityType?: string; entityId?: string; details?: unknown }) => {
    const { error } = await (m.service as { from: (t: string) => { insert: (r: unknown) => Promise<{ error: { message: string } | null }> } })
      .from('admin_audit_logs').insert({ actor_id: e.actorId, action: e.action, entity_type: e.entityType ?? null,
        entity_id: e.entityId ?? null, details: e.details ?? null, ip_address: null });
    return error ? { error: error.message } : {};
  },
}));
vi.mock('@/lib/pdf/receipt-generator', () => ({ generateReceiptPdf: async () => Buffer.from('%PDF-receipt') }));
vi.mock('@/lib/pdf/ticket-generator', () => ({ generateTicketsPdf: async () => Buffer.from('%PDF-ticket') }));
// WhatsApp delivery receipts arrive by webhook; here they have arrived by the time the handler waits.
vi.mock('@/lib/channels/delivery-wait', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/channels/delivery-wait')>()),
  awaitWhatsAppDelivery: async () => 'settled',
}));

vi.stubEnv('META_CLOUD_ACCESS_TOKEN', 'EAAplatform');

import { sendProactiveConfirmation } from '@/lib/payments/send-confirmation';
import { encryptToken } from '@/lib/encryption';

const pool = new pg.Pool({ connectionString: URL_DB, max: 20, options: '-c timezone=UTC' });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const db = createPgSupabase(pool) as Row;
db.auth = { admin: { getUserById: async (id: string) => {
  const [u] = await q('SELECT id, email FROM auth.users WHERE id = $1', [id]);
  return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'User not found' } };
} } };
db.storage = { from: (bucket: string) => ({
  upload: async () => ({ data: { path: 'x' }, error: null }),
  createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://storage.invalid/${bucket}/${path}` }, error: null }),
}) };
m.service = db;

let serial = 0;
const digits = () => `23483${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 13);
const metaId = () => String(Math.floor(1e14 + Math.random() * 9e14));
const insert = async (table: string, row: Row) =>
  (await q(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
    Object.values(row).map(v => (v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v))))[0];

// ── Meta, stubbed at fetch ──
type Call = { path: string; method: string; auth: string; to?: string; type?: string; text?: string };
let calls: Call[] = [];
const sends = (phoneNumberId: string) => calls.filter(c => c.path.endsWith(`/${phoneNumberId}/messages`));
const templateLookups = () => calls.filter(c => c.path.endsWith('/message_templates'));

const ROUTES = {
  merchant_stripe: { gateway: 'stripe', metadata: { payment_origin: 'connect', connect: true }, fee: 75, direct: true, payout: false },
  merchant_paystack: { gateway: 'paystack', metadata: { payment_origin: 'connect', connect: true }, fee: 75, direct: true, payout: false },
  waaiio_stripe: { gateway: 'stripe', metadata: { payment_origin: 'platform' }, fee: 75, direct: false, payout: true },
  waaiio_paystack: { gateway: 'paystack', metadata: { payment_origin: 'platform' }, fee: 75, direct: false, payout: true },
  direct_transfer: { gateway: 'direct', metadata: { payment_origin: 'direct_transfer' }, fee: 0, direct: true, payout: false },
  saved_card: { gateway: 'paystack', metadata: { payment_origin: 'platform', saved_method: true }, fee: 75, direct: false, payout: true, method: 'saved_card' },
} as const;
type Route = keyof typeof ROUTES;
type State = 'never_left' | 'before_leave' | 'in_pass' | 'after_pass' | 'key_gone';

/** A shop with its own number, a booking and its rules (one of each customer/owner-facing action). */
async function makeShop(state: State) {
  const id = randomUUID(), owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
  await insert('businesses', { id, name: 'S6a money shop', slug: `s6m-${id}`, bot_code: `M6${id.slice(0, 8).toUpperCase()}`, owner_id: owner,
    country_code: 'NG', address: '1 Test', city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'transfer', subscription_tier: 'business' });
  await q(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
    VALUES ($1, 'purchased', 1000000, 'NGN', 1000000, $2)`, [id, `s6m-${id}`]);
  const left = state !== 'never_left' && state !== 'before_leave';
  const channel = await insert('whatsapp_channels', { business_id: id, country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud',
    phone_number: digits(), phone_number_id: metaId(), waba_id: metaId(), connection_method: 'embedded_signup', connection_status: 'active',
    is_active: !left, meta_access_token: encryptToken(`EAAown${serial++}`) });
  if (left) {
    await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id, retired_at, usable_until, key_erased_at)
      VALUES ($1, $2, 'own_number_leave', $3, $4, $5, $6, $7)`, [channel.id, id, channel.phone_number, channel.phone_number_id,
      state === 'after_pass' ? new Date(Date.now() - 31 * 864e5) : new Date(),
      state === 'after_pass' ? new Date(Date.now() - 864e5) : new Date(Date.now() + 29 * 864e5),
      state === 'key_gone' ? new Date() : null]);
  }
  for (const [action_type, action_payload] of [
    ['send_message', { message: 'Thanks for booking, see you soon' }],
    ['send_template', { template_name: 'booking_thanks', template_params: [] }],
    ['notify_owner', { message: 'A booking was paid' }],
  ] as const) {
    await insert('bot_rules', { business_id: id, name: `rule ${action_type}`, trigger_event: 'booking_completed', conditions: [],
      action_type, action_payload, is_active: true, priority: 1 });
  }
  const service = await insert('services', { business_id: id, name: 'Haircut', price: 5000, duration_minutes: 30 });
  return { id, owner, channel, service };
}

/** A paid booking with the money rows process-success leaves for its route. */
async function paidBooking(shop: Awaited<ReturnType<typeof makeShop>>, route: Route, inboundChannelId = shop.channel.id) {
  const r = ROUTES[route];
  const booking = await insert('bookings', { business_id: shop.id, user_id: shop.owner, service_id: shop.service.id, date: '2026-12-20', time: '10:00',
    party_size: 1, reference_code: `S6M-${randomUUID().slice(0, 8).toUpperCase()}`, guest_phone: '+2348099990001', guest_name: 'Ada', status: 'confirmed',
    flow_type: 'appointment', total_amount: 5000 });
  const payment = await insert('payments', { business_id: shop.id, booking_id: booking.id, amount: 5000, currency: 'NGN', gateway: r.gateway,
    gateway_reference: `s6m-${randomUUID()}`, gateway_status: 'success', status: 'success', paid_at: new Date(), finalization_completed_at: new Date(), payment_authority_version: 1,
    ...('method' in r ? { payment_method: r.method } : {}),
    metadata: { ...r.metadata, _inbound_channel_id: inboundChannelId, _confirmation_origin: 'whatsapp' } });
  await insert('platform_fees', { business_id: shop.id, payment_id: payment.id, booking_id: booking.id, transaction_amount: 5000,
    fee_percentage: r.fee ? 1.5 : 0, fee_flat: 0, fee_total: r.fee, tier: 'business', is_direct_transfer: r.direct });
  if (r.payout) {
    await insert('business_payouts', { business_id: shop.id, period_start: '2026-12-01', period_end: '2026-12-07', gross_amount: 5000,
      platform_fee: r.fee, net_amount: 5000 - r.fee });
  }
  return { booking, payment };
}

/** The money rows of one payment, with ids and times taken out, as a twin's would read. */
const CONFIRMATION_COLUMNS = /^(id|business_id|booking_id|created_at|updated_at|paid_at|gateway_reference|metadata)$|confirmation|claim/;
async function money(shop: string, payment: string) {
  const clean = (rows: Row[]) => rows.map(row => Object.fromEntries(Object.entries(row)
    .filter(([k]) => !CONFIRMATION_COLUMNS.test(k) && !/_id$|_at$/.test(k))));
  return {
    payments: clean(await q('SELECT * FROM payments WHERE id = $1', [payment])),
    platform_fees: clean(await q('SELECT * FROM platform_fees WHERE payment_id = $1', [payment])),
    business_payouts: clean(await q('SELECT * FROM business_payouts WHERE business_id = $1 ORDER BY gross_amount', [shop])),
    payout_adjustments: clean(await q('SELECT * FROM payout_adjustments WHERE business_id = $1', [shop])),
    saved_payment_methods: clean(await q('SELECT * FROM saved_payment_methods WHERE business_id = $1', [shop])),
  };
}

async function confirm(payment: Row) {
  return sendProactiveConfirmation(db as never, { id: payment.id, amount: Number(payment.amount), booking_id: payment.booking_id,
    business_id: payment.business_id, gateway: payment.gateway, metadata: payment.metadata } as never);
}
const terminal = async (payment: string) => (await q('SELECT confirmation_terminal_reason AS r, confirmation_sent_at AS s FROM payments WHERE id = $1', [payment]))[0];

beforeAll(async () => {
  // The live project's service role has Supabase's platform default table privileges; the CI replay
  // deliberately has none (scripts/ci-bootstrap-test-db.sh). Restated here, in this disposable database only,
  // for the tables no migration ever granted or revoked (no ACL). Tables a migration locked down keep their
  // ACL as it is (own_number_retirements stays unreadable).
  await q(`DO $$ DECLARE t regclass; BEGIN
    FOR t IN SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relacl IS NULL LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO service_role', t);
    END LOOP; END $$`);
  await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), NULL)`, [JSON.stringify({ messaging_financial_gate: true,
    messaging_pricing: { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { marketing: 800, utility: 300, service: 0, '*': 500, sms_cost: 698 } } } } })]);
});
afterAll(() => pool.end());
beforeEach(() => {
  calls = []; m.mails = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    let body: Row = {};
    try { body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : {}; } catch { body = {}; }
    calls.push({ path: u.pathname, method: init?.method ?? 'GET', auth: String((init?.headers as Row)?.Authorization ?? ''),
      to: body.to, type: body.type, text: body.text?.body });
    if (u.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }], contacts: [] });
    if (u.pathname.endsWith('/media')) return Response.json({ id: `media-${randomUUID()}` });
    if (u.pathname.endsWith('/message_templates')) return Response.json({ data: [{ name: 'booking_thanks', status: 'APPROVED', category: 'UTILITY' }] });
    return Response.json({});
  });
});

const EXPECTED: Record<Exclude<State, 'never_left'>, { status: string }> = {
  before_leave: { status: 'completed' },
  in_pass: { status: 'completed' },
  after_pass: { status: 'not_deliverable' },
  key_gone: { status: 'not_deliverable' },
};

describe('S6a money matrix: a left number never changes money (contract §4.2)', () => {
  const cases = (Object.keys(ROUTES) as Route[]).flatMap(route => (Object.keys(EXPECTED) as (keyof typeof EXPECTED)[]).map(state => [route, state] as const));

  it.each(cases)('%s × %s: money rows equal the never-left twin\'s and are untouched', async (route, state) => {
    const twin = await makeShop('never_left');
    const shop = await makeShop(state);
    const tp = await paidBooking(twin, route);
    const sp = await paidBooking(shop, route);
    const twinBefore = await money(twin.id, tp.payment.id);
    const shopBefore = await money(shop.id, sp.payment.id);
    expect(shopBefore).toEqual(twinBefore);

    expect(await confirm(tp.payment)).toEqual({ status: 'completed' });
    const result = await confirm(sp.payment);
    expect(result.status).toBe(EXPECTED[state].status);

    const twinAfter = await money(twin.id, tp.payment.id);
    const shopAfter = await money(shop.id, sp.payment.id);
    expect(twinAfter).toEqual(twinBefore);
    expect(shopAfter).toEqual(shopBefore);
    expect(shopAfter).toEqual(twinAfter);

    const out = sends(shop.channel.phone_number_id);
    if (state === 'before_leave') {
      // A live number: the receipt and the shop's own automation go out on it, as for the twin.
      expect(out.map(c => c.text)).toContain('Thanks for booking, see you soon');
    } else if (state === 'in_pass') {
      // Receipt only: every send is to the customer, none is a rule message or template.
      expect(out.length).toBeGreaterThan(0);
      expect(out.every(c => c.to === '2348099990001')).toBe(true);
      expect(out.map(c => c.text)).not.toContain('Thanks for booking, see you soon');
      expect(out.filter(c => c.type === 'template' || c.type === 'interactive')).toEqual([]);
    } else {
      expect(out).toEqual([]);
      expect(await terminal(sp.payment.id)).toMatchObject({ r: 'not_deliverable', s: null });
    }
  });
});

describe('S6a pass: rule automation never uses the left number (review B P1-1, real sealed rule actions)', () => {
  it('never-left twin: the shop\'s rule message and template go out on its number (the rules do fire)', async () => {
    const twin = await makeShop('never_left');
    const { payment } = await paidBooking(twin, 'waaiio_paystack');
    expect(await confirm(payment)).toEqual({ status: 'completed' });
    const texts = sends(twin.channel.phone_number_id).map(c => c.text);
    expect(texts).toContain('Thanks for booking, see you soon');
    expect(templateLookups().length).toBeGreaterThan(0);
  });

  it('in the pass: only the receipt goes out; no rule message, template, template lookup or owner ping; actions settled', async () => {
    const shop = await makeShop('in_pass');
    const { payment } = await paidBooking(shop, 'waaiio_paystack');
    expect(await confirm(payment)).toEqual({ status: 'completed' });
    const out = sends(shop.channel.phone_number_id);
    expect(out.map(c => c.text)).not.toContain('Thanks for booking, see you soon');
    expect(out.filter(c => c.type === 'template')).toEqual([]);
    expect(out.every(c => c.to === '2348099990001')).toBe(true); // nothing to the owner on the left number
    expect(templateLookups()).toEqual([]);
    const actions = await q<{ action_type: string; status: string }>(
      'SELECT action_type, status FROM payment_rule_action_executions WHERE payment_id = $1 ORDER BY action_type', [payment.id]);
    expect(actions.map(a => a.action_type)).toEqual(['notify_owner', 'send_message', 'send_template']);
    expect(actions.every(a => ['completed', 'failed', 'indeterminate'].includes(a.status))).toBe(true);
    expect(actions.find(a => a.action_type === 'send_template')?.status).toBe('failed'); // no Meta client: never emitted
    expect(await terminal(payment.id)).toMatchObject({ r: null });
  });

  it('a second run sends nothing more and changes no money', async () => {
    const shop = await makeShop('in_pass');
    const { payment } = await paidBooking(shop, 'waaiio_stripe');
    await confirm(payment);
    const first = sends(shop.channel.phone_number_id).length;
    const before = await money(shop.id, payment.id);
    calls = [];
    const again = await confirm(payment);
    expect(again.status).not.toBe('completed_again');
    expect(sends(shop.channel.phone_number_id)).toEqual([]);
    expect(first).toBeGreaterThan(0);
    expect(await money(shop.id, payment.id)).toEqual(before);
  });

  it('another shop\'s payment naming this shop\'s left number: never sent on it; that payment is retried as today', async () => {
    const shop = await makeShop('in_pass');
    const other = await makeShop('never_left');
    const { payment } = await paidBooking(other, 'merchant_paystack', shop.channel.id);
    const before = await money(other.id, payment.id);
    const result = await confirm(payment);
    expect(result).toMatchObject({ status: 'retryable_failed', reason: 'whatsapp_origin_missing_channel' });
    expect(sends(shop.channel.phone_number_id)).toEqual([]);
    expect(await money(other.id, payment.id)).toEqual(before);
    expect(JSON.stringify(m.mails)).not.toContain('old number was left'); // no left-number alert
  });
});
