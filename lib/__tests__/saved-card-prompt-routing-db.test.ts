/**
 * Saved-card prompt flow on the shared number: where a customer's typed card PIN goes, and what the chat log,
 * rules and chats keep. The real webhook route (signed), bot, saved-card offer and PIN code, the activation
 * retry worker, on a real PostgreSQL with every migration applied, called as service_role. Only Meta's and
 * Stripe's answers are stand-ins (and the Stripe account check of the shop).
 * FAILS, never skips, without TEST_DATABASE_URL. It must not share a database with another suite.
 */
import { createHash, createHmac, randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { NextRequest } from 'next/server';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error('TEST_DATABASE_URL is required for the saved-card prompt routing tests');

const m = vi.hoisted(() => ({ service: null as unknown, evidence: null as Record<string, unknown> | null }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn(), setTag: vi.fn(), withScope: vi.fn() }));
// Stripe's API: the card the customer chose to save at Checkout, and the redisplay change.
vi.mock('@/lib/payments/stripe-saved-card', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  extractStripeSavedCardEvidence: async () => m.evidence,
  downgradeAllowRedisplay: async () => true,
}));
// The shop's Stripe account set-up (Stripe Connect / own keys) is not what is tested here.
vi.mock('@/lib/payments/saved-card-compat', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  return { ...real, isCompatibleForSavedCard: async (db: unknown, id: string, gateway: string) => gateway === 'stripe'
    ? { compatible: true } : (real.isCompatibleForSavedCard as (a: unknown, b: string, c: string) => unknown)(db, id, gateway) };
});

const pool = new pg.Pool({ connectionString: URL, max: 30 });
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
const log: string[] = [];
const service = createPgSupabase(pool, log, async () => undefined, () => false);
m.service = service;
const rpc = async <T>(name: string, args: Record<string, unknown>) => {
  const { data, error } = await service.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
};

type Sent = { wamid: string; number: string; to: string; text: string; ids: string[] };
let sent: Sent[] = [];
vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: string }) => {
  const body = JSON.parse(init?.body || '{}'), wamid = `wamid.${randomUUID()}`;
  if (!String(input).includes('/messages')) throw new Error(`unexpected request ${String(input)}`);
  if (body.status !== 'read') {
    const i = body.interactive;
    sent.push({ wamid, number: /\/([^/]+)\/messages/.exec(String(input))![1], to: body.to, text: body.text?.body ?? i?.body?.text ?? '',
      ids: [...(i?.action?.buttons ?? []).map((b: { reply: { id: string } }) => b.reply.id),
        ...(i?.action?.sections ?? []).flatMap((s: { rows: { id: string }[] }) => s.rows.map(r => r.id))] });
  }
  return new Response(JSON.stringify({ messages: [{ id: wamid }], success: true }), { status: 200 });
}));

let serial = 0;
const digitsOf = () => `23483${String(Date.now()).slice(-6)}${String(serial++).padStart(3, '0')}`.slice(0, 14);
const customer = () => `2348${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
type Channel = { id: string; pid: string; digits: string };
let NG: Channel, US: Channel;
async function makeChannel(over: Record<string, unknown> = {}): Promise<Channel> {
  const digits = digitsOf(), pid = `pid${digits}`;
  const row: Record<string, unknown> = { country_code: 'NG', channel_type: 'shared', provider: 'meta_cloud', phone_number: digits,
    phone_number_id: pid, waba_id: 'waba', connection_status: 'active', meta_access_token: 'key', ...over };
  const keys = Object.keys(row);
  const id = await one<string>(`INSERT INTO whatsapp_channels (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  return { id, pid, digits };
}
const word = () => Array.from(randomUUID().replace(/-/g, '').slice(0, 9), c => 'bcdfghjklmnprstv'[parseInt(c, 16)]).join('');
type Shop = { id: string; owner: string; code: string; name: string };
async function makeShop(channel: Channel, country = 'NG', botCode?: string): Promise<Shop> {
  const owner = randomUUID(), id = randomUUID();
  const name = `${word()} ${word()}`, code = botCode ?? `ZP${word().toUpperCase()}`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
  const row: Record<string, unknown> = { id, name, bot_code: code, slug: `pin-${id}`, owner_id: owner, country_code: country, address: '1 Test', city: 'T',
    neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'shared', assigned_channel_id: channel.id };
  const keys = Object.keys(row);
  await q(`INSERT INTO businesses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  return { id, owner, code, name };
}

const { POST } = await import('@/app/api/webhook/meta-cloud/route');
async function deliver(channel: Channel, from: string, message: Record<string, unknown>): Promise<Sent[]> {
  const before = sent.length;
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: channel.pid, display_phone_number: channel.digits },
    contacts: [{ wa_id: from, profile: { name: 'Ada' } }],
    messages: [{ from, id: `wamid.${randomUUID()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] });
  const res = await POST(new NextRequest('https://www.waaiio.com/api/webhook/meta-cloud', { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}` } }));
  expect(res.status).toBe(200);
  return sent.slice(before).filter(s => s.to.replace(/\D/g, '') === from);
}
const text = (channel: Channel, from: string, t: string) => deliver(channel, from, { type: 'text', text: { body: t } });
const tap = (channel: Channel, from: string, id: string) => {
  const message = sent.filter(s => s.number === channel.pid && s.to.replace(/\D/g, '') === from && s.ids.includes(id)).at(-1);
  return deliver(channel, from, { ...(message ? { context: { from: channel.digits, id: message.wamid } } : {}),
    type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: 'Tap' } } });
};
const texts = (s: Sent[]) => s.map(x => x.text).join('\n');
const idsOf = (s: Sent[]) => s.flatMap(x => x.ids);

/** The customer opens the shop's chat on the shared number by its code. */
async function openChat(channel: Channel, shop: Shop, from: string) {
  const out = await text(channel, from, shop.code);
  expect(out.length).toBeGreaterThan(0);
  const conversation = await rpc<{ session: { business_id: string } | null }>('get_shared_conversation', { p_phone: from, p_channel_id: channel.id });
  expect(conversation.session?.business_id).toBe(shop.id);
}
const openShop = async (channel: Channel, from: string) =>
  (await rpc<{ session: { business_id: string | null } | null }>('get_shared_conversation', { p_phone: from, p_channel_id: channel.id })).session?.business_id ?? null;

/**
 * Rows anywhere in the public schema whose text holds this PIN as a value of its own. Ids (UUIDs) are taken
 * out first, and a PIN inside a longer run of letters or digits does not count: the random customer phone,
 * ids and times can contain the same four digits by chance (CI once failed when the phone held the PIN).
 */
async function rowsHolding(value: string): Promise<Record<string, number>> {
  expect(value).toMatch(/^\d{4}$/);
  const out: Record<string, number> = {};
  for (const { relname } of await q<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)) {
    const n = await one<number>(`SELECT count(*)::int FROM public."${relname}" x
      WHERE regexp_replace(x::text, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '', 'gi') ~ ('(^|[^[:alnum:]])' || $1 || '([^[:alnum:]]|$)')`, [value]);
    if (n) out[relname] = n;
  }
  return out;
}

/** A successful card payment by this customer at this shop, as the payment code leaves it. */
async function paid(shop: Shop, from: string, channel: Channel, gateway: 'paystack' | 'stripe', meta: Record<string, unknown> = {}): Promise<string> {
  const booking = randomUUID(), payment = randomUUID(), c = await pool.connect();
  try {
    await c.query('SET session_replication_role = replica'); // only these two fixture rows
    await c.query(`INSERT INTO bookings (id, business_id, user_id, guest_phone, reference_code, date, time, party_size) VALUES ($1, $2, $5, $3, $4, current_date, '10:00', 1)`,
      [booking, shop.id, `+${from}`, `R${booking.slice(0, 8)}`, randomUUID()]);
    await c.query(`INSERT INTO payments (id, business_id, booking_id, amount, gateway, status, gateway_reference, metadata) VALUES ($1, $2, $3, 100, $4, 'success', $5, $6)`,
      [payment, shop.id, booking, gateway, `ref_${payment}`, JSON.stringify({ payment_origin: 'platform', _inbound_channel_id: channel.id, ...meta })]);
  } finally { await c.query('SET session_replication_role = origin'); c.release(); }
  return payment;
}
const paystackAuth = (last4: string) => ({ authorization_code: `AUTH_${randomUUID().slice(0, 8)}`, customer_code: 'CUS_same', email: 'ada@test.example',
  reusable: true, brand: 'visa', last4, exp_month: '12', exp_year: '2030', card_type: 'visa', bank: 'Test Bank' });
const stripeEvidence = (pm: string, last4: string) => ({ consented: true, paymentMethodId: pm, customerId: 'cus_same', paymentIntentId: `pi_${randomUUID()}`,
  cardBrand: 'visa', cardLast4: last4, cardExpMonth: 12, cardExpYear: 2030 });
const pinHash = (pin: string, from: string) => createHash('sha256').update(`${pin}:+${from}`).digest('hex');
const savedCards = (from: string) => q<{ gateway: string; pin_hash: string; pin_attempts: number; stripe_payment_method_id: string | null; card_last4: string; credential_version: number }>(
  `SELECT gateway, pin_hash, pin_attempts, stripe_payment_method_id, card_last4, credential_version FROM saved_payment_methods WHERE customer_phone = $1 AND is_active`, [`+${from}`]);

/** Stripe: the customer ticked "Save card" at Checkout; the step after the payment runs. */
async function stripeConsent(shop: Shop, from: string, channel: Channel, pm: string, last4: string) {
  const payment = await paid(shop, from, channel, 'stripe');
  m.evidence = stripeEvidence(pm, last4);
  const { checkStripeConsentAndOffer } = await import('@/lib/payments/saved-card-offer');
  const before = sent.length;
  expect(await checkStripeConsentAndOffer(service as never, payment, `+${from}`, shop.id, null)).toBe('pending');
  return { payment, out: sent.slice(before).filter(s => s.to.replace(/\D/g, '') === from) };
}
/** Paystack: the PIN question for this payment's card, as the Save card tap leaves it. */
async function paystackPinQuestion(shop: Shop, from: string, channel: Channel, last4 = '4081') {
  const auth = paystackAuth(last4);
  const payment = await paid(shop, from, channel, 'paystack', { _card_authorization: auth });
  const { session_id } = await rpc<{ session_id: string }>('establish_saved_card_session', {
    p_canon_phone: `+${from}`, p_business_id: shop.id, p_current_step: 'save_card_pin',
    p_session_data: { _inbound_channel_id: channel.id, _save_card_pending: true, _save_card_business_id: shop.id, _save_card_gateway: 'paystack',
      _save_card_auth: auth, _save_card_payment_id: payment, _save_card_offer_id: null, _replace_offer_id: null, _saved_card_channel_id: channel.id },
  });
  return { payment, sessionId: session_id };
}

const CREATE_B = (b: Shop) => `Create a 4-digit PIN for your saved card at ${b.name}. This is a Waaiio PIN, not your bank PIN.`;
const WRONG_CHAT = (a: Shop, b: Shop) => `It looks like you sent your card PIN while chatting with ${a.name}. We did not keep it. Tap below to set your PIN for ${b.name}, or send your message to ${a.name} again.`;
const NO_CHAT = (b: Shop) => `It looks like you sent your card PIN. We did not keep it. Tap below to set your PIN for ${b.name}.`;

beforeAll(async () => {
  vi.stubEnv('META_APP_SECRET', 'app-secret');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  vi.stubEnv('CRON_SECRET', 'cron-secret');
  // The replay starts Supabase's default rights at migration 508; production's older tables have them too.
  const added = new Set(readdirSync('supabase/catalog-deltas').flatMap(f => JSON.parse(readFileSync(`supabase/catalog-deltas/${f}`, 'utf8')).changes)
    .filter((c: { identity: string; operation: string }) => c.operation === 'add' && c.identity.startsWith('table:public.')).map((c: { identity: string }) => c.identity.slice(13)));
  for (const { relname } of await q<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)) {
    if (!added.has(relname)) await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${relname}" TO service_role`);
  }
  [NG, US] = [await makeChannel(), await makeChannel({ country_code: 'US' })];
});
beforeEach(() => { sent = []; log.length = 0; m.evidence = null; });
afterAll(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await pool.end(); });

describe('case 1: Stripe PIN question for B while A\'s chat is open on the shared number', () => {
  it('sends the Set my PIN button first; four digits get Waaiio\'s reply and are not stored; the button opens B and the PIN saves the card', async () => {
    const [a, b] = [await makeShop(US, 'US'), await makeShop(US, 'US')];
    const from = customer();
    await openChat(US, a, from);
    const { out } = await stripeConsent(b, from, US, `pm_${randomUUID()}`, '4242');
    // The button, not a typed question, while A's chat is open.
    expect(idsOf(out).some(id => id.startsWith('cardpin_set:'))).toBe(true);
    expect(texts(out)).not.toMatch(/PIN/);
    expect(await openShop(US, from)).toBe(a.id);

    // She types her PIN anyway, into A's chat.
    const pin = '7316';
    const before = await rowsHolding(pin);
    const reply = await text(US, from, pin);
    expect(texts(reply)).toBe(WRONG_CHAT(a, b));
    expect(idsOf(reply)).toHaveLength(2);
    expect(await rowsHolding(pin)).toEqual(before);
    expect(await one<number>(`SELECT count(*)::int FROM chat_messages WHERE business_id = $1`, [a.id])).toBe(0);
    expect(await openShop(US, from)).toBe(a.id);

    // "Set my PIN for B": B's chat, then the question, then the PIN.
    const asked = await tap(US, from, idsOf(reply)[0]);
    expect(texts(asked)).toBe(CREATE_B(b));
    expect(await openShop(US, from)).toBe(b.id);
    await text(US, from, pin);
    const cards = await savedCards(from);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ gateway: 'stripe', pin_hash: pinHash(pin, from) });
  });

  it('"Message A" sets the PIN question aside: the same four digits sent again reach A', async () => {
    const [a, b] = [await makeShop(US, 'US'), await makeShop(US, 'US')];
    const from = customer();
    await openChat(US, a, from);
    await stripeConsent(b, from, US, `pm_${randomUUID()}`, '4444');
    const reply = await text(US, from, '2500');
    expect(texts(reply)).toBe(WRONG_CHAT(a, b));
    expect(await tap(US, from, idsOf(reply)[1])).toEqual([]);
    const again = await text(US, from, '2500');
    expect(texts(again)).not.toContain('card PIN');
    expect(await openShop(US, from)).toBe(a.id);
    // B's question can still be answered with its button.
    const asked = await tap(US, from, idsOf(reply)[0]);
    expect(texts(asked)).toBe(CREATE_B(b));
  });
});

describe('case 2: the PIN typed to pay with a saved card, in the right chat', () => {
  it('the chat log keeps a mark; message rules, keywords and shop codes do not read it', async () => {
    const b = await makeShop(NG);
    const pin = '8264';
    // Another shop whose code is these four digits, and a keyword of this shop with them.
    await makeShop(NG, 'NG', pin);
    const from = customer();
    await openChat(NG, b, from);
    const method = await one<string>(`INSERT INTO saved_payment_methods (business_id, customer_phone, gateway, authorization_code, customer_code, authorization_email,
      card_last4, card_brand, is_active, pin_hash, pin_attempts) VALUES ($1, $2, 'paystack', 'AUTH_pay', 'CUS_pay', 'a@test.example', '4081', 'visa', true, $3, 0) RETURNING id`,
      [b.id, `+${from}`, pinHash('1111', from)]);
    await q(`INSERT INTO bot_rules (business_id, name, trigger_event, conditions, action_type, action_payload, priority, is_active)
      VALUES ($1, 'echo', 'message_received', '[]', 'send_message', '{"message":"Echo: {{message_text}}"}', 1, true)`, [b.id]);
    await q(`INSERT INTO bot_keywords (keyword, match_type, action_type, payload, priority, scope, business_id, is_active)
      VALUES ($1, 'exact', 'reply', '{"message":"KEYWORD HIT"}', 100, 'business', $2, true)`, [pin, b.id]);
    await q(`UPDATE bot_sessions SET current_step = 'process_payment', session_data = session_data || $2::jsonb WHERE whatsapp_number = $1 AND business_id = $3`,
      [from, JSON.stringify({ _awaiting_card_pin: true, _saved_method_id: method, amount: 100, reference_code: 'RTEST' }), b.id]);
    const out = await text(NG, from, pin);
    expect(texts(out)).toContain('Wrong PIN');
    expect(texts(out)).not.toContain('KEYWORD HIT');
    expect(await openShop(NG, from)).toBe(b.id);
    expect(texts(out)).not.toContain(`Echo: ${pin}`);
    const logText = await one<string>(`SELECT conversation_log::text FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2`, [from, b.id]);
    expect(logText).not.toContain(pin);
    expect(logText).toContain('[hidden]');
    // Cancel still ends the payment step.
    const cancelled = await text(NG, from, 'cancel');
    expect(cancelled.length).toBeGreaterThan(0);
    expect(await one<string>(`SELECT current_step FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2 AND is_active`, [from, b.id]) ?? 'ended')
      .not.toBe('process_payment');
  });
});

describe('case 2b: the open chat asked for the PIN itself', () => {
  it('its PIN goes to its own payment step even while another shop\'s card PIN question waits', async () => {
    const [a, b] = [await makeShop(NG), await makeShop(NG)];
    const from = customer();
    await paystackPinQuestion(b, from, NG);
    await openChat(NG, a, from);
    const method = await one<string>(`INSERT INTO saved_payment_methods (business_id, customer_phone, gateway, authorization_code, customer_code, authorization_email,
      card_last4, card_brand, is_active, pin_hash, pin_attempts) VALUES ($1, $2, 'paystack', 'AUTH_a', 'CUS_a', 'a@test.example', '4081', 'visa', true, $3, 0) RETURNING id`,
      [a.id, `+${from}`, pinHash('1111', from)]);
    await q(`UPDATE bot_sessions SET current_step = 'process_payment', session_data = session_data || $2::jsonb WHERE whatsapp_number = $1 AND business_id = $3`,
      [from, JSON.stringify({ _awaiting_card_pin: true, _saved_method_id: method, amount: 100, reference_code: 'RTEST' }), a.id]);
    const out = await text(NG, from, '6402');
    expect(texts(out)).toContain('Wrong PIN');
    expect(texts(out)).not.toContain('It looks like you sent your card PIN');
  });
});

describe('case 3: four digits in A\'s chat while B waits for a replace PIN', () => {
  it('B\'s PIN tries stay unchanged', async () => {
    const [a, b] = [await makeShop(NG), await makeShop(NG)];
    const from = customer();
    await q(`INSERT INTO saved_payment_methods (business_id, customer_phone, gateway, authorization_code, customer_code, authorization_email,
      card_last4, card_brand, is_active, pin_hash, pin_attempts) VALUES ($1, $2, 'paystack', 'AUTH_old', 'CUS_same', 'a@test.example', '1111', 'visa', true, $3, 0)`,
      [b.id, `+${from}`, pinHash('9999', from)]);
    const { sessionId } = await paystackPinQuestion(b, from, NG, '5555');
    await q(`UPDATE bot_sessions SET current_step = 'replace_card_pin' WHERE id = $1`, [sessionId]);
    await openChat(NG, a, from);
    for (const n of ['1204', '1205', '1206']) expect(texts(await text(NG, from, n))).toBe(WRONG_CHAT(a, b));
    expect((await savedCards(from))[0].pin_attempts).toBe(0);
  });
});

describe('case 4: no shop chat open on the shared number', () => {
  it('four digits after the PIN chat expired get Waaiio\'s reply, are not stored; the button makes the PIN chat again and saves the card', async () => {
    const b = await makeShop(NG);
    const from = customer();
    const { sessionId } = await paystackPinQuestion(b, from, NG);
    await q(`UPDATE bot_sessions SET expires_at = now() - interval '2 hours' WHERE id = $1`, [sessionId]);
    const pin = '5823';
    const before = await rowsHolding(pin);
    const reply = await text(NG, from, pin);
    expect(texts(reply)).toBe(NO_CHAT(b));
    expect(idsOf(reply)).toEqual([`cardpin_set:${sessionId}`]);
    expect(await rowsHolding(pin)).toEqual(before);
    const asked = await tap(NG, from, `cardpin_set:${sessionId}`);
    expect(texts(asked)).toContain('Create a *4-digit Waaiio PIN* (not your bank/ATM PIN)');
    expect(await openShop(NG, from)).toBe(b.id);
    const saved = await text(NG, from, pin);
    expect(texts(saved)).toContain('Card saved!');
    expect((await savedCards(from))[0]).toMatchObject({ gateway: 'paystack', pin_hash: pinHash(pin, from) });
  });

  it('a Save card tap with no chat open opens B\'s chat before the PIN question', async () => {
    const b = await makeShop(NG);
    const from = customer();
    const auth = paystackAuth('4081');
    const payment = await paid(b, from, NG, 'paystack', { _card_authorization: auth });
    await q(`INSERT INTO payment_saved_card_offers (payment_id, customer_phone, business_id, offer_type, state, card_display, channel_id, sent_at)
      VALUES ($1, $2, $3, 'save', 'sent', 'VISA ****4081', $4, now())`, [payment, `+${from}`, b.id, NG.id]);
    const asked = await deliver(NG, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `save_card_accept:${payment}`, title: 'Save card' } } });
    expect(texts(asked)).toContain('Create a *4-digit Waaiio PIN*');
    expect(await openShop(NG, from)).toBe(b.id);
    const pin = '3071';
    expect(texts(await text(NG, from, pin))).toContain('Card saved!');
    expect((await savedCards(from))[0].pin_hash).toBe(pinHash(pin, from));
    expect(await one<number>(`SELECT count(*)::int FROM bot_sessions WHERE whatsapp_number = $1 AND session_data ? '_directory_query'`, [from])).toBe(0);
  });

  it('a Stripe PIN question with no chat open opens B\'s chat and asks in the approved words', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    const { out } = await stripeConsent(b, from, US, `pm_${randomUUID()}`, '1881');
    expect(texts(out)).toBe(CREATE_B(b));
    expect(await openShop(US, from)).toBe(b.id);
  });
});

describe('case 5: typed "save card" in A\'s chat when the newest payment was at B', () => {
  it('uses only A\'s payments: A\'s chat stays A\'s, B gets no PIN question', async () => {
    const [a, b] = [await makeShop(NG), await makeShop(NG)];
    const from = customer();
    await openChat(NG, a, from);
    await paid(b, from, NG, 'paystack', { _card_authorization: paystackAuth('4081') });
    const out = await text(NG, from, 'save card');
    expect(texts(out)).toContain('No recent payment found');
    expect(await openShop(NG, from)).toBe(a.id);
    expect(await one<number>(`SELECT count(*)::int FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2`, [from, b.id])).toBe(0);
  });
});

describe('case 6: Stripe "replace card"', () => {
  it('checks the existing PIN, counts wrong tries, then really replaces the card and detaches the old one', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    const oldPm = `pm_old_${randomUUID()}`, newPm = `pm_new_${randomUUID()}`;
    await q(`INSERT INTO saved_payment_methods (business_id, customer_phone, gateway, stripe_payment_method_id, stripe_customer_id, card_last4, card_brand, is_active, pin_hash, pin_attempts)
      VALUES ($1, $2, 'stripe', $3, 'cus_same', '1111', 'visa', true, $4, 0)`, [b.id, `+${from}`, oldPm, pinHash('2468', from)]);
    const { out } = await stripeConsent(b, from, US, newPm, '9999');
    expect(texts(out)).toContain('Enter your existing *Waaiio PIN* to update your saved card.');
    const wrong = await text(US, from, '1357');
    expect(texts(wrong)).toContain('Wrong PIN. 2 attempts remaining.');
    expect((await savedCards(from))[0]).toMatchObject({ stripe_payment_method_id: oldPm, pin_attempts: 1 });
    const right = await text(US, from, '2468');
    expect(texts(right)).toContain('Card updated to *VISA ****9999*');
    const cards = await savedCards(from);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ stripe_payment_method_id: newPm, card_last4: '9999', pin_attempts: 0, pin_hash: pinHash('2468', from), credential_version: 2 });
    expect(await q(`SELECT operation_type, source_event FROM provider_cleanup_operations WHERE provider_object_id = $1`, [oldPm]))
      .toEqual([{ operation_type: 'detach', source_event: 'replacement' }]);
  });

  async function savedStripeCard(b: Shop, from: string) {
    const oldPm = `pm_old_${randomUUID()}`, newPm = `pm_new_${randomUUID()}`;
    await q(`INSERT INTO saved_payment_methods (business_id, customer_phone, gateway, stripe_payment_method_id, stripe_customer_id, card_last4, card_brand, is_active, pin_hash, pin_attempts)
      VALUES ($1, $2, 'stripe', $3, 'cus_same', '1111', 'visa', true, $4, 0)`, [b.id, `+${from}`, oldPm, pinHash('2468', from)]);
    return { oldPm, newPm };
  }

  it('a cancel that went through first leaves the saved card as it was', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    const { oldPm, newPm } = await savedStripeCard(b, from);
    const { payment } = await stripeConsent(b, from, US, newPm, '9999');
    // The PIN message was read before the cancel went through.
    const [stale] = await q(`SELECT * FROM bot_sessions WHERE whatsapp_number IN ($1, $2) AND business_id = $3 AND is_active
      AND current_step IN ('save_card_pin', 'verify_card_pin')`, [from, `+${from}`, b.id]);
    expect(stale).toBeTruthy();
    expect(await rpc<{ success: boolean }>('cancel_transaction_card_setup', { p_session_id: stale.id, p_expected_version: stale.version,
      p_payment_id: payment, p_customer_phone: `+${from}`, p_business_id: b.id, p_session_data: {} })).toMatchObject({ success: true });
    const { handleCardPinStep } = await import('@/lib/bot/handlers/saved-cards');
    const replies: string[] = [];
    await handleCardPinStep(service as never, async (_to, t) => { replies.push(t); }, from, stale as never, '2468');
    expect(replies.join('\n')).not.toContain('Card updated');
    expect((await savedCards(from))[0]).toMatchObject({ stripe_payment_method_id: oldPm, card_last4: '1111', credential_version: 1 });
    expect(await q(`SELECT 1 FROM provider_cleanup_operations WHERE provider_object_id = $1`, [oldPm])).toEqual([]);
    expect(await one<string>(`SELECT state FROM payment_saved_card_offers WHERE payment_id = $1`, [payment])).toBe('declined');
  });

  it('the right PIN records a replacement an earlier try put in place without recording it', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    const { oldPm, newPm } = await savedStripeCard(b, from);
    const { payment } = await stripeConsent(b, from, US, newPm, '9999');
    // The earlier try changed the card, then could not record the offer.
    await q(`UPDATE saved_payment_methods SET stripe_payment_method_id = $1, card_last4 = '9999', credential_version = 2 WHERE stripe_payment_method_id = $2`, [newPm, oldPm]);
    const right = await text(US, from, '2468');
    expect(texts(right)).toContain('Card updated to *VISA ****9999*');
    const cards = await savedCards(from);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ stripe_payment_method_id: newPm, credential_version: 2, pin_hash: pinHash('2468', from) });
    expect(['committed', 'confirmed']).toContain(await one<string>(`SELECT state FROM payment_saved_card_offers WHERE payment_id = $1`, [payment]));
  });

  it('keeps the old card to detach when it could not be queued, and the right PIN queues it', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    const { oldPm, newPm } = await savedStripeCard(b, from);
    const { payment } = await stripeConsent(b, from, US, newPm, '9999');
    // The detach queue refuses this card once.
    const fn = `fail_detach_${randomUUID().replace(/-/g, '')}`;
    await q(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF NEW.provider_object_id = '${oldPm}' THEN RAISE EXCEPTION 'queue unavailable'; END IF; RETURN NEW; END $f$`);
    await q(`CREATE TRIGGER ${fn} BEFORE INSERT ON provider_cleanup_operations FOR EACH ROW EXECUTE FUNCTION public.${fn}()`);
    let first: Sent[];
    try {
      first = await text(US, from, '2468');
    } finally {
      await q(`DROP TRIGGER ${fn} ON provider_cleanup_operations`);
      await q(`DROP FUNCTION public.${fn}()`);
    }
    expect(texts(first)).toContain('Something went wrong. Please try again.');
    expect(texts(first)).not.toContain('Card updated');
    expect(await q(`SELECT 1 FROM provider_cleanup_operations WHERE provider_object_id = $1`, [oldPm])).toEqual([]);
    expect(await one<string>(`SELECT state FROM payment_saved_card_offers WHERE payment_id = $1`, [payment])).toBe('accepted');

    const right = await text(US, from, '2468');
    expect(texts(right)).toContain('Card updated to *VISA ****9999*');
    expect(await q(`SELECT operation_type, source_event FROM provider_cleanup_operations WHERE provider_object_id = $1`, [oldPm]))
      .toEqual([{ operation_type: 'detach', source_event: 'replacement' }]);
    expect((await savedCards(from))[0]).toMatchObject({ stripe_payment_method_id: newPm, credential_version: 2 });
    expect(['committed', 'confirmed']).toContain(await one<string>(`SELECT state FROM payment_saved_card_offers WHERE payment_id = $1`, [payment]));
  });
});

describe('case 7: the activation retry worker and an expired PIN chat', () => {
  it('makes the expired PIN chat again before it asks', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    const payment = await paid(b, from, US, 'stripe', { stripe_pm_id: `pm_${randomUUID()}`, stripe_customer_id: 'cus_same' });
    const { offer_id } = await rpc<{ offer_id: string }>('create_provider_consented_offer', {
      p_payment_id: payment, p_customer_phone: `+${from}`, p_business_id: b.id, p_offer_type: 'save', p_consent_source: 'provider_checkout',
      p_consented_at: new Date().toISOString(), p_card_display: 'VISA ****7777', p_current_method_id: null, p_channel_id: US.id,
    });
    const { session_id } = await rpc<{ session_id: string }>('establish_saved_card_session', {
      p_canon_phone: `+${from}`, p_business_id: b.id, p_current_step: 'save_card_pin', p_session_data: { _inbound_channel_id: US.id, _save_card_offer_id: offer_id },
    });
    await q(`UPDATE bot_sessions SET expires_at = now() - interval '1 hour' WHERE id = $1`, [session_id]);
    const { GET } = await import('@/app/api/cron/saved-card-activation-retry/route');
    const res = await GET(new NextRequest('https://www.waaiio.com/api/cron/saved-card-activation-retry', { headers: { authorization: 'Bearer cron-secret' } }));
    expect(res.status).toBe(200);
    expect(await one<boolean>(`SELECT expires_at > now() FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2 AND is_active`, [from, b.id])).toBe(true);
    const asked = sent.filter(s => s.to.replace(/\D/g, '') === from);
    expect(texts(asked)).toBe(CREATE_B(b));
  });
});

describe('case 8: session clean-up inside the 24 hours', () => {
  it('a PIN question whose chat ran out and was cleaned up still gets four digits answered by Waaiio', async () => {
    const [a, b] = [await makeShop(NG), await makeShop(NG)];
    const from = customer();
    const { sessionId } = await paystackPinQuestion(b, from, NG);
    await q(`UPDATE bot_sessions SET expires_at = now() - interval '3 hours' WHERE id = $1`, [sessionId]);
    const { GET } = await import('@/app/api/cron/cleanup-sessions/route');
    const res = await GET(new NextRequest('https://www.waaiio.com/api/cron/cleanup-sessions', { headers: { authorization: 'Bearer cron-secret' } }));
    expect(res.status).toBe(200);
    await openChat(NG, a, from);
    const pin = '9152';
    const before = await rowsHolding(pin);
    const reply = await text(NG, from, pin);
    expect(texts(reply)).toBe(WRONG_CHAT(a, b));
    expect(await rowsHolding(pin)).toEqual(before);
    const asked = await tap(NG, from, `cardpin_set:${sessionId}`);
    expect(texts(asked)).toContain('Create a *4-digit Waaiio PIN*');
    expect(await openShop(NG, from)).toBe(b.id);
  });
});

describe('case 8b: a PIN chat that was ended', () => {
  it('no longer claims four digits, and its button opens nothing', async () => {
    const [a, b] = [await makeShop(NG), await makeShop(NG)];
    const from = customer();
    const { sessionId } = await paystackPinQuestion(b, from, NG);
    await q(`UPDATE bot_sessions SET is_active = false WHERE id = $1`, [sessionId]); // admin "end session"
    await openChat(NG, a, from);
    expect(texts(await text(NG, from, '4170'))).not.toContain('card PIN');
    const tapped = await deliver(NG, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `cardpin_set:${sessionId}`, title: 'Tap' } } });
    expect(texts(tapped)).not.toMatch(/Create a/);
    expect(await openShop(NG, from)).toBe(a.id);
  });
});

describe('case 9: a Save card tap on a shared number other than the payment\'s', () => {
  it('opens B\'s PIN chat on the number the customer is on', async () => {
    const other = await makeChannel();
    const b = await makeShop(NG);
    const from = customer();
    const auth = paystackAuth('4081');
    const payment = await paid(b, from, other, 'paystack', { _card_authorization: auth });
    await q(`INSERT INTO payment_saved_card_offers (payment_id, customer_phone, business_id, offer_type, state, card_display, channel_id, sent_at)
      VALUES ($1, $2, $3, 'save', 'sent', 'VISA ****4081', $4, now())`, [payment, `+${from}`, b.id, other.id]);
    const asked = await deliver(NG, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `save_card_accept:${payment}`, title: 'Save card' } } });
    expect(texts(asked)).toContain('Create a *4-digit Waaiio PIN*');
    expect(await openShop(NG, from)).toBe(b.id);
  });
  it('when B\'s PIN chat cannot be opened there, sends the Set my PIN button, not the question', async () => {
    const other = await makeChannel();
    const b = await makeShop(other);
    const from = customer();
    const auth = paystackAuth('4081');
    const payment = await paid(b, from, other, 'paystack', { _card_authorization: auth });
    await q(`INSERT INTO payment_saved_card_offers (payment_id, customer_phone, business_id, offer_type, state, card_display, channel_id, sent_at)
      VALUES ($1, $2, $3, 'save', 'sent', 'VISA ****4081', $4, now())`, [payment, `+${from}`, b.id, other.id]);
    const asked = await deliver(NG, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `save_card_accept:${payment}`, title: 'Save card' } } });
    expect(texts(asked)).not.toMatch(/PIN/);
    expect(idsOf(asked).some(id => id.startsWith('cardpin_set:'))).toBe(true);
    expect(await openShop(NG, from)).toBe(null);
  });
});

describe('case 10: an early message that looks up the customer\'s chat', () => {
  it('keeps a card PIN question from the last 24 hours open; older PIN questions and other expired chats are closed', async () => {
    const [b, c, d] = [await makeShop(NG), await makeShop(NG), await makeShop(NG)];
    const from = customer();
    const { sessionId } = await paystackPinQuestion(b, from, NG);
    await q(`UPDATE bot_sessions SET expires_at = now() - interval '2 hours' WHERE id = $1`, [sessionId]);
    const { sessionId: oldPin } = await paystackPinQuestion(c, from, NG);
    const { sessionId: other } = await paystackPinQuestion(d, from, NG);
    await q(`UPDATE bot_sessions SET current_step = 'select_capability', expires_at = now() - interval '2 hours' WHERE id = $1`, [other]);
    const conn = await pool.connect();
    try {
      await conn.query('SET session_replication_role = replica'); // keep the old updated_at
      await conn.query(`UPDATE bot_sessions SET expires_at = now() - interval '25 hours', updated_at = now() - interval '25 hours' WHERE id = $1`, [oldPin]);
    } finally { await conn.query('SET session_replication_role = origin'); conn.release(); }
    await text(NG, from, 'yes');
    const active = async (id: string) => one<boolean>(`SELECT is_active FROM bot_sessions WHERE id = $1`, [id]);
    expect(await active(sessionId)).toBe(true);
    expect(await active(oldPin)).toBe(false);
    expect(await active(other)).toBe(false);
    const pin = '6390';
    const before = await rowsHolding(pin);
    const reply = await text(NG, from, pin);
    expect(texts(reply)).toBe(NO_CHAT(b));
    expect(idsOf(reply)).toEqual([`cardpin_set:${sessionId}`]);
    expect(await rowsHolding(pin)).toEqual(before);
  });
});

describe('case 11: a shop that blocked the customer, no chat open', () => {
  it('a Save card tap opens nothing and sends nothing', async () => {
    const b = await makeShop(NG);
    const from = customer();
    await q(`INSERT INTO blocked_phones (business_id, phone) VALUES ($1, $2)`, [b.id, `+${from}`]);
    const payment = await paid(b, from, NG, 'paystack', { _card_authorization: paystackAuth('4081') });
    await q(`INSERT INTO payment_saved_card_offers (payment_id, customer_phone, business_id, offer_type, state, card_display, channel_id, sent_at)
      VALUES ($1, $2, $3, 'save', 'sent', 'VISA ****4081', $4, now())`, [payment, `+${from}`, b.id, NG.id]);
    const asked = await deliver(NG, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `save_card_accept:${payment}`, title: 'Save card' } } });
    expect(texts(asked)).not.toMatch(/PIN/);
    expect(idsOf(asked).some(id => id.startsWith('cardpin_set:'))).toBe(false);
    expect(await openShop(NG, from)).toBe(null);
    expect(await one<number>(`SELECT count(*)::int FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2`, [from, b.id])).toBe(0);
  });

  it('typed "save card" opens nothing and sends nothing', async () => {
    const b = await makeShop(NG);
    const from = customer();
    await q(`INSERT INTO blocked_phones (business_id, phone) VALUES ($1, $2)`, [b.id, from]);
    await paid(b, from, NG, 'paystack', { _card_authorization: paystackAuth('4081') });
    const out = await text(NG, from, 'save card');
    expect(texts(out)).not.toMatch(/PIN/);
    expect(await openShop(NG, from)).toBe(null);
    expect(await one<number>(`SELECT count(*)::int FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2`, [from, b.id])).toBe(0);
  });

  it('the Stripe PIN question does not open the shop\'s chat: the button comes instead, and it opens nothing', async () => {
    const b = await makeShop(US, 'US');
    const from = customer();
    await q(`INSERT INTO blocked_phones (business_id, phone) VALUES ($1, $2)`, [b.id, `+${from}`]);
    const { out } = await stripeConsent(b, from, US, `pm_${randomUUID()}`, '1881');
    expect(texts(out)).not.toBe(CREATE_B(b));
    const button = idsOf(out).find(id => id.startsWith('cardpin_set:'));
    expect(button).toBeTruthy();
    expect(await openShop(US, from)).toBe(null);
    const tapped = await tap(US, from, button!);
    expect(texts(tapped)).not.toMatch(/Create a/);
    expect(await openShop(US, from)).toBe(null);
  });

  it('"Set my PIN" opens nothing for a shop whose messaging is suspended', async () => {
    const b = await makeShop(NG);
    const from = customer();
    const { sessionId } = await paystackPinQuestion(b, from, NG);
    await q(`UPDATE bot_sessions SET expires_at = now() - interval '2 hours' WHERE id = $1`, [sessionId]);
    await q(`UPDATE businesses SET messaging_suspended = true WHERE id = $1`, [b.id]);
    const tapped = await deliver(NG, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `cardpin_set:${sessionId}`, title: 'Tap' } } });
    expect(texts(tapped)).not.toMatch(/Create a/);
    expect(await openShop(NG, from)).toBe(null);
  });
});
