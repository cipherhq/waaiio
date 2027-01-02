/**
 * Own number S2b: what customers get on the shared number, and on the shop's own number, after the shop
 * connects. The real webhook route (signed), channel lookup, bot, sender and own_number_connect, on a real
 * PostgreSQL with every migration applied, called as service_role. Only Meta's HTTP answers are stand-ins.
 * FAILS, never skips, without TEST_DATABASE_URL. It must not share a database with another suite.
 */
import { createHmac, randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { NextRequest } from 'next/server';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';
import { merchantEntryPrefill } from '@/lib/whatsapp/prefill-messages';
import type { BotSession } from '@/lib/bot/bot-types';
import { MONEY_KEYS, MONEY_STEPS } from '@/lib/bot/money-in-progress';
import { PAYMENT_WAITING_STEPS } from '@/lib/payments/stale-button-parser';
import type { SupabaseClient } from '@supabase/supabase-js';

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error('TEST_DATABASE_URL is required for the own-number shared bot tests');

const m = vi.hoisted(() => ({ service: null as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn(), setTag: vi.fn(), withScope: vi.fn() }));

// Read once when lib/encryption loads, so set before any import below. An own number's key is stored encrypted (S3).
vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
const { encryptToken } = await import('@/lib/encryption');

const pool = new pg.Pool({ connectionString: URL, max: 30 });
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
const log: string[] = [];
/** Calls so far, without the tables of process-wide caches: they are read again when a cache runs out, whoever asks. */
const calledTimes = () => log.filter(x => x !== 'select:delivery_operational_settings'
  && !/:(platform_settings|platform_config_versions|bot_translation_platform_overrides|bot_keywords|countries)$/.test(x)).length;
let beforeRpc: (name: string) => Promise<void> = async () => undefined;
let failRead: (table: string, cols: string) => boolean = () => false;
const service = createPgSupabase(pool, log, name => beforeRpc(name), (table, cols) => failRead(table, cols));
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
const digitsOf = () => `23482${String(Date.now()).slice(-6)}${String(serial++).padStart(3, '0')}`.slice(0, 14);
const customer = () => `2348${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
type Channel = { id: string; pid: string; digits: string };
let SHARED: Channel, SHARED2: Channel;
async function makeChannel(over: Record<string, unknown> = {}): Promise<Channel> {
  const digits = digitsOf(), pid = `pid${digits}`;
  const row: Record<string, unknown> = { country_code: 'NG', channel_type: 'shared', provider: 'meta_cloud', phone_number: digits,
    phone_number_id: pid, waba_id: 'waba', connection_status: 'active', meta_access_token: 'key', ...over };
  const keys = Object.keys(row);
  const id = await one<string>(`INSERT INTO whatsapp_channels (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  return { id, pid, digits };
}
/** Nothing like another shop's name, so the search never mixes them. */
const word = () => Array.from(randomUUID().replace(/-/g, '').slice(0, 11), c => 'bcdfghjklmnprstv'[parseInt(c, 16)]).join('');
type Shop = { id: string; owner: string; code: string; name: string };
async function makeShop(over: Record<string, unknown> = {}): Promise<Shop> {
  const owner = randomUUID(), id = randomUUID();
  const name = `${word()} ${word()}`, code = `ZQ${word().toUpperCase()}`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
  const row: Record<string, unknown> = { id, name, bot_code: code, slug: `s2b-${id}`, owner_id: owner, country_code: 'NG', address: '1 Test', city: 'T',
    neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'shared', assigned_channel_id: SHARED.id, ...over };
  const keys = Object.keys(row);
  await q(`INSERT INTO businesses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  await rpc('own_number_notice_prove', { p_owner_id: owner, p_email: `${owner}@test.example`, p_method: 'code', p_proof_id: randomUUID() });
  return { id, owner, code, name };
}
/** The real connect; the shop's own number. */
async function connect(shop: Shop): Promise<Channel> {
  const digits = digitsOf(), pid = `pid${digits}`;
  const attempt = await rpc<string>('own_number_start_attempt', { p_business_id: shop.id, p_owner_id: shop.owner, p_phone_number: `+${digits}`,
    p_phone_number_id: pid, p_waba_id: 'waba', p_meta_access_token: encryptToken('ownkey'), p_meta_token_expires_at: new Date(Date.now() + 5e9).toISOString(), p_registration_pin: 'pin' });
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  const out = await rpc<{ channel_id: string }>('own_number_connect', { p_attempt_id: attempt, p_business_id: shop.id, p_owner_id: shop.owner });
  return { id: out.channel_id, pid, digits };
}
async function movedShop(over: Record<string, unknown> = {}) {
  const shop = await makeShop(over);
  return { shop, own: await connect(shop) };
}

const { POST } = await import('@/app/api/webhook/meta-cloud/route');
/** One signed delivery from Meta; what Waaiio sent in answer. */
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
/** A tap, with the message it was tapped in, as Meta reports it: the latest one that offered this id, or the one given. */
const tap = (channel: Channel, from: string, id: string, kind: 'button' | 'list' = 'button', on: Sent | null | undefined = undefined) => {
  const message = on === undefined ? sent.filter(s => s.number === channel.pid && s.to.replace(/\D/g, '') === from && s.ids.includes(id)).at(-1) : on;
  return deliver(channel, from, { ...(message ? { context: { from: channel.digits, id: message.wamid } } : {}),
    type: 'interactive', interactive: { type: `${kind}_reply`, [`${kind}_reply`]: { id, title: 'Tap' } } });
};

const movedText = (shop: Shop) => `*${shop.name}* now has its own WhatsApp number. Message them here: https://www.waaiio.com/m/${shop.code}`;
const LOOP = 'Your business selection changed. Please send the business code again.';
// #1790, Owner wording 2027-01-01: the reply when the customer's own unfinished chat with the shop blocks the selection.
const UNFINISHED = "You have an unfinished chat with this business. Please finish it on the business's own WhatsApp number, or try again later.";
const UNAVAILABLE = 'This business is currently unavailable. Please try again later.';
const texts = (s: Sent[]) => s.map(x => x.text);
const sessions = (phone: string) => q<{ id: string; business_id: string | null; is_active: boolean; session_data: Record<string, unknown>; current_step: string }>(
  'SELECT id, business_id, is_active, session_data, current_step FROM bot_sessions WHERE whatsapp_number = $1 ORDER BY created_at', [phone]);
const shopSessions = async (phone: string, shop: Shop) => (await sessions(phone)).filter(s => s.business_id === shop.id && s.is_active);
const attempts = (phone: string) => q<{ business_id: string | null; attempt_scope: string; channel_id: string; financial_disposition: string; payer: string | null }>(
  `SELECT business_id, attempt_scope, channel_id, financial_disposition, payer FROM message_send_attempts WHERE regexp_replace(recipient_phone, '[^0-9]', '', 'g') = $1 ORDER BY created_at`, [phone]);
/** The reply is Waaiio's: platform scope, no shop, shared number, nothing reserved. */
async function expectPlatform(phone: string, n = 1) {
  const rows = await attempts(phone);
  expect(rows).toHaveLength(n);
  for (const row of rows) expect(row).toMatchObject({ business_id: null, attempt_scope: 'platform', channel_id: SHARED.id, financial_disposition: 'pending_authorization', payer: null });
}
/** A payment this customer made at this shop. */
async function paidAt(shop: Shop, from: string): Promise<string> {
  const booking = randomUUID(), payment = randomUUID(), c = await pool.connect();
  try {
    await c.query('SET session_replication_role = replica'); // only these two fixture rows
    await c.query(`INSERT INTO bookings (id, business_id, user_id, guest_phone, reference_code, date, time, party_size) VALUES ($1, $2, $5, $3, $4, current_date, '10:00', 1)`, [booking, shop.id, `+${from}`, `R${booking.slice(0, 8)}`, randomUUID()]);
    await c.query(`INSERT INTO payments (id, business_id, booking_id, amount, gateway, status, gateway_reference) VALUES ($1, $2, $3, 100, 'paystack', 'success', $4)`, [payment, shop.id, booking, payment]);
  } finally { await c.query('SET session_replication_role = origin'); c.release(); }
  return payment;
}
/** Owner's older kind: a dedicated number from before own-number connecting, no connect record. */
async function olderMoved(shop: Shop): Promise<Channel> {
  const own = await makeChannel({ channel_type: 'dedicated', business_id: shop.id, connection_method: 'waaiio_hosted' });
  await q(`UPDATE businesses SET wa_method = 'transfer', assigned_channel_id = $2 WHERE id = $1`, [shop.id, own.id]);
  return own;
}
/** The customer has an account with this number. */
async function withProfile(from: string): Promise<string> {
  const user = await one<string>('SELECT id FROM profiles WHERE phone = $1', [`+${from}`]) ?? randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user, `${user}@test.example`]);
  await q('INSERT INTO profiles (id, phone) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET phone = $2', [user, `+${from}`]);
  return user;
}
/** The customer's live chat with the shop is at this step. */
const liveAt = (shop: Shop, from: string, step: string) => q(`INSERT INTO bot_sessions (whatsapp_number, business_id, current_step, session_data, is_active, expires_at)
  VALUES ($1, $2, $3, $4, true, now() + interval '10 minutes') ON CONFLICT (whatsapp_number, business_id) WHERE business_id IS NOT NULL
  DO UPDATE SET current_step = $3, session_data = $4, is_active = true, expires_at = now() + interval '10 minutes'`, [from, shop.id, step, JSON.stringify({ _inbound_channel_id: SHARED.id })]);
const endChats = (from: string) => q('UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1', [from]);
const setMode = (mode: string) => q(`SELECT private.own_number_set_mode($1, 'test', 'test')`, [mode]);
const ageReplies = (by: string) => q(`UPDATE own_number_counters SET hits = ARRAY(SELECT h - $1::interval FROM unnest(hits) h) WHERE key LIKE 'moved_reply:%'`, [by]);
const ageConnect = (shop: Shop, by: string) => q(`UPDATE own_number_audit SET created_at = created_at - $2::interval WHERE business_id = $1 AND action = 'connect'`, [shop.id, by]);
/** The last message this customer got. */
const lastTo = (from: string) => sent.filter(s => s.to.replace(/\D/g, '') === from).at(-1)!;
/** The next reply in this chat: the first choice of the message before. */
const next = (channel: Channel, from: string, last: Sent[]) => tap(channel, from, last.flatMap(x => x.ids)[0] ?? 'no-choice-offered', 'list');
/** A customer whose chat with the shop started on the shared number. */
async function chatting(shop: Shop): Promise<string> {
  const from = customer();
  const out = await text(SHARED, from, shop.code);
  expect(texts(out).join()).not.toContain(LOOP);
  expect((await shopSessions(from, shop))).toHaveLength(1);
  return from;
}

beforeAll(async () => {
  vi.stubEnv('META_APP_SECRET', 'app-secret');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  // The replay starts Supabase's default rights at migration 508; production's older tables have them too.
  // Tables added since keep exactly the rights their migrations gave (own_number_* among them).
  const added = new Set(readdirSync('supabase/catalog-deltas').flatMap(f => JSON.parse(readFileSync(`supabase/catalog-deltas/${f}`, 'utf8')).changes)
    .filter((c: { identity: string; operation: string }) => c.operation === 'add' && c.identity.startsWith('table:public.')).map((c: { identity: string }) => c.identity.slice(13)));
  for (const { relname } of await q<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)) {
    if (!added.has(relname)) await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${relname}" TO service_role`);
  }
  await q(`SELECT private.own_number_set_mode('everyone', 'test', 'test')`);
  [SHARED, SHARED2] = [await makeChannel(), await makeChannel({ country_code: 'US' })];
});
beforeEach(() => { sent = []; log.length = 0; beforeRpc = async () => undefined; failRead = () => false; });
afterAll(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await pool.end(); });

describe('a shop that never moved is served as before', () => {
  it('its code opens its chat on the shared number, and the chat goes on', async () => {
    const replies = () => one<number>(`SELECT count(*)::int FROM own_number_counters WHERE key LIKE 'moved_reply:%'`);
    const before = await replies(), shop = await makeShop(), from = await chatting(shop);
    expect((await attempts(from)).every(a => a.business_id === shop.id)).toBe(true);
    const [first] = await shopSessions(from, shop);
    const out = await next(SHARED, from, sent);
    expect(out.length).toBeGreaterThan(0);
    expect((await shopSessions(from, shop)).map(x => x.id)).toEqual([first.id]);
    expect(await replies()).toBe(before);
  });
  it('gains no read: every step makes as many calls as before this change, and none to own-number records', async () => {
    const shop = await makeShop();
    let from = customer();
    const calls: Record<string, number> = {};
    let last: Sent[] = [];
    const settled = () => new Promise(r => setTimeout(r, 100)); // fire-and-forget counters
    const step = async (name: string, run: () => Promise<Sent[]>) => { 
      await settled(); log.length = 0; last = await run(); await settled(); calls[name] = calledTimes();
      expect(log.join()).not.toMatch(/own_number/);
    };
    const end = () => q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    await step('code', () => text(SHARED, from, shop.code));
    await step('next reply', () => next(SHARED, from, last));
    await step('mid-flow Hi', () => text(SHARED, from, 'Hi'));
    await step('start over', () => tap(SHARED, from, 'restart_yes'));
    await end();
    await step('old View Options', () => tap(SHARED, from, `menu:${shop.id}`));
    await end();
    await step('old My bookings', () => tap(SHARED, from, `pc_history:bookings:${shop.id}`));
    await step('go back', () => tap(SHARED, from, 'go_back_biz'));
    await step('directory', () => text(SHARED, from, 'directory'));
    await step('name', () => text(SHARED, from, shop.name));
    // Two open chats, "yes" to a waitlist notice, and a card button while the other shop's chat is the bound one.
    const other = await makeShop();
    from = customer();
    await text(SHARED, from, shop.code);
    await text(SHARED, from, other.code);
    await q(`INSERT INTO waitlist_entries (business_id, customer_phone, customer_name, status, notified_at) VALUES ($1, $2, 'Ada', 'notified', now())`, [shop.id, `+${from}`]);
    await step('waitlist yes', () => text(SHARED, from, 'yes'));
    await text(SHARED, from, other.code);
    await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1 AND business_id = $2`, [from, other.id]);
    const payment = await paidAt(shop, from);
    await step('card menu', () => tap(SHARED, from, `savedcard_menu:${payment}`));
    await step('unknown words', () => text(SHARED, customer(), 'NOSUCHSHOPCODE77'));
    // Counted on main fbf8aec1c with this test (the changed app files taken from there).
    // M598 (fair-use replies, requirements r4.2 R-C2a) adds exactly one bot_sessions read per inbound message
    // for each shop that replies (lib/messaging/reply-turn.ts), so every step that replies for a shop is +1;
    // directory and unknown words reply for no shop and are unchanged. Checked call by call against main b2f74ece0.
    // Verify Q25/F18c adds one mandatory early shared-context read on every
    // inbound, even while Verify is off, to protect any private report draft
    // before ordinary dispatch. The own-number record prohibition above stays.
    // #1766: "waitlist yes" no longer sends the update to status 'confirmed' (refused by the M020 CHECK), so it is one call fewer.
    expect(calls).toEqual({ code: 62, 'next reply': 43, 'mid-flow Hi': 82, 'start over': 52, 'old View Options': 69, 'old My bookings': 27,
      'go back': 65, directory: 23, name: 65, 'waitlist yes': 73, 'card menu': 72, 'unknown words': 28 });
  });
  it.each<[string, (shop: Shop) => Promise<unknown>]>([
    ['its pointer is the shared number', async shop => q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [shop.id])],
    ['it has no pointer', async shop => q(`UPDATE businesses SET wa_method = 'own_phone', assigned_channel_id = NULL WHERE id = $1`, [shop.id])],
    ['its pointer is another shop\'s number', async shop => {
      const other = await movedShop();
      await q(`UPDATE businesses SET wa_method = 'transfer', assigned_channel_id = $2 WHERE id = $1`, [shop.id, other.own.id]);
    }],
    ['its pointer is nobody\'s dedicated number', async shop => {
      const loose = await makeChannel({ channel_type: 'dedicated' });
      await q(`UPDATE businesses SET wa_method = 'transfer', assigned_channel_id = $2 WHERE id = $1`, [shop.id, loose.id]);
    }],
  ])('a shop without an own number, off the shared number, keeps today\'s answer: %s', async (_n, change) => {
    const shop = await makeShop(), from = customer();
    await change(shop);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([LOOP]);
  });
  it('a shop with no method recorded is served as before, whatever its pointer', async () => {
    const shop = await makeShop(), from = customer();
    await olderMoved(shop);
    await q('UPDATE businesses SET wa_method = NULL WHERE id = $1', [shop.id]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([LOOP]);
  });
  it('with both pointers, the first one counts, as in the /m link', async () => {
    const shop = await makeShop(), from = customer();
    const dead = await makeChannel({ channel_type: 'dedicated', business_id: shop.id, connection_method: 'waaiio_hosted', is_active: false });
    await olderMoved(shop);
    await q('UPDATE businesses SET whatsapp_channel_id = $2 WHERE id = $1', [shop.id, dead.id]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
  });
  it('an older shop whose working number is in the second pointer gets the reply', async () => {
    const shop = await makeShop(), from = customer();
    const own = await olderMoved(shop);
    await q('UPDATE businesses SET assigned_channel_id = NULL, whatsapp_channel_id = $2 WHERE id = $1', [shop.id, own.id]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
  });
});

describe('a new message about a shop that moved', () => {
  it('its code gets the approved reply, as Waaiio, and leaves nothing behind', async () => {
    const { shop } = await movedShop(), from = customer();
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    await expectPlatform(from);
    expect(await sessions(from)).toEqual([]);
    expect(await one('SELECT count(*)::int FROM bot_conversation_bindings WHERE whatsapp_number = $1', [from])).toBe(0);
  });
  it.each([
    ['lower case', (s: Shop) => s.code.toLowerCase()],
    ['a capability link', (s: Shop) => `${s.code}:payment`],
    ['a giving link', (s: Shop) => `${s.code}:giving:3f2a9c1d`],
    ['connect <code>', (s: Shop) => `connect ${s.code}`],
    ['switch <code>', (s: Shop) => `switch ${s.code}`],
    ['the shop\'s full name', (s: Shop) => s.name],
  ])('%s: the same reply, no session with the shop, nothing billed to it', async (_n, words) => {
    const { shop } = await movedShop(), from = customer();
    expect(texts(await text(SHARED, from, words(shop)))).toEqual([movedText(shop)]);
    await expectPlatform(from);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('a pick from the suggestion list', async () => {
    const { shop } = await movedShop(), from = customer();
    const offered = await text(SHARED, from, shop.name.slice(0, -1)); // one letter short
    expect(offered.flatMap(o => o.ids)).toContain('biz_0');
    expect(texts(await tap(SHARED, from, 'biz_0'))).toEqual([movedText(shop)]);
    await expectPlatform(from, 2);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('a past-shop pick after Hi', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    await connect(shop);
    const greeting = await text(SHARED, from, 'Hi');
    const pick = greeting.flatMap(g => g.ids).find(id => /^(dir_biz_|biz_0)/.test(id));
    expect(pick).toBeTruthy();
    expect(texts(await tap(SHARED, from, pick!))).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('once per customer and shop in any 24 hours, also around midnight; another shop and another customer still get theirs', async () => {
    const { shop } = await movedShop(), { shop: other } = await movedShop(), from = customer();
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    expect(await text(SHARED, from, `${shop.code}:payment`)).toEqual([]);
    await ageReplies('23 hours 59 minutes');
    expect(await text(SHARED, from, shop.code)).toEqual([]);
    expect(texts(await text(SHARED, from, other.code))).toEqual([movedText(other)]);
    expect(texts(await text(SHARED, customer(), shop.code))).toEqual([movedText(shop)]);
    await ageReplies('2 minutes');
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    expect(await sessions(from)).toEqual([]);
  });
  it('ten messages at the same moment get one reply', async () => {
    const { shop } = await movedShop(), from = customer();
    await Promise.all(Array.from({ length: 10 }, (_, i) => text(SHARED, from, i % 2 ? shop.code : `${shop.code}:payment`)));
    expect(texts(sent.filter(s => s.to.replace(/\D/g, '') === from))).toEqual([movedText(shop)]);
  });
  it('the stored key holds no phone number and no shop, and differs per customer and per secret', async () => {
    const { shop } = await movedShop(), from = customer();
    const keysNow = async () => (await q<{ key: string }>(`SELECT key FROM own_number_counters WHERE key LIKE 'moved_reply:%'`)).map(r => r.key);
    const before = new Set(await keysNow());
    await text(SHARED, from, shop.code);
    const mine = (await keysNow()).filter(k => !before.has(k));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/^moved_reply:[0-9a-f]{64}$/);
    expect(mine[0]).not.toContain(from);
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'cd'.repeat(32));
    await text(SHARED, from, shop.code);
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
    expect((await keysNow()).filter(k => !before.has(k))).toHaveLength(2);
  });
  it('no limit record, no reply: an unreadable limit or a missing secret sends nothing and starts nothing', async () => {
    const { shop } = await movedShop(), from = customer();
    await q('REVOKE EXECUTE ON FUNCTION own_number_take(text,integer,interval) FROM service_role');
    try { expect(await text(SHARED, from, shop.code)).toEqual([]); }
    finally { await q('GRANT EXECUTE ON FUNCTION own_number_take(text,integer,interval) TO service_role'); }
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', '');
    try { expect(await text(SHARED, from, shop.code)).toEqual([]); }
    finally { vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32)); }
    expect(await sessions(from)).toEqual([]);
  });
  it('the shop\'s number cannot be read: today\'s "try again shortly", no session', async () => {
    const { shop } = await movedShop(), from = customer();
    await q('REVOKE SELECT ON own_number_health FROM service_role');
    try { expect(texts(await text(SHARED, from, shop.code))).toEqual(['Business selection is temporarily unavailable. Please try again shortly.']); }
    finally { await q('GRANT SELECT ON own_number_health TO service_role'); }
    await expectPlatform(from);
    expect(await sessions(from)).toEqual([]);
  });
  it('the shop\'s channel cannot be read: the same', async () => {
    const { shop } = await movedShop(), from = customer();
    failRead = (table, cols) => table === 'whatsapp_channels' && cols.startsWith('channel_type, business_id, is_active');
    expect(texts(await text(SHARED, from, shop.code))).toEqual(['Business selection is temporarily unavailable. Please try again shortly.']);
    expect(await sessions(from)).toEqual([]);
  });
  it('a customer who already chats on the own number keeps that chat', async () => {
    const { shop, own } = await movedShop(), from = customer();
    await text(own, from, 'Hi');
    const [chat] = await shopSessions(from, shop);
    expect(chat.session_data._inbound_channel_id).toBe(own.id);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([chat.id]);
  });
  it('the shop connects while the message is being handled: the reply, and no session left over', async () => {
    const shop = await makeShop(), from = customer();
    beforeRpc = async name => { if (name === 'select_shared_conversation') { beforeRpc = async () => undefined; await connect(shop); } };
    const out = texts(await text(SHARED, from, shop.code));
    expect(out).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('the same race, when the message had picked up the customer\'s own-number chat: that chat stays', async () => {
    const shop = await makeShop(), from = customer();
    await text(SHARED2, from, shop.code); // an open chat row of this customer and shop, not bound on SHARED
    await q(`UPDATE bot_sessions SET is_active = true WHERE whatsapp_number = $1`, [from]);
    const [chat] = await shopSessions(from, shop);
    beforeRpc = async name => {
      if (name !== 'select_shared_conversation') return;
      beforeRpc = async () => undefined;
      const own = await connect(shop);
      await q(`UPDATE bot_sessions SET session_data = jsonb_build_object('_inbound_channel_id', $2::text) WHERE id = $1`, [chat.id, own.id]);
    };
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    expect((await shopSessions(from, shop)).map(x => x.id)).toEqual([chat.id]);
  });
  it('suppresses guidance when a concurrent selection change leaves a different shop authoritative', async () => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code);
    const prior = await rpc<{ version:number; business_id:string; session:{id:string} }>('get_shared_conversation', {p_phone:from,p_channel_id:SHARED.id});
    const priorAttempts = await attempts(from);
    beforeRpc = async name => {
      if (name !== 'select_shared_conversation') return;
      beforeRpc = async () => undefined;
      await q('UPDATE bot_conversation_bindings SET version = version + 1 WHERE whatsapp_number = $1', [from]);
    };
    log.length = 0;
    expect(texts(await text(SHARED, from, shop.code))).toEqual([]);
    expect(log.filter(x => x === 'select:blocked_phones')).toHaveLength(1);
    expect(await rpc('get_shared_conversation', {p_phone:from,p_channel_id:SHARED.id})).toMatchObject({
      version:prior.version+1,business_id:other.id,session:{id:prior.session.id},
    });
    expect(await attempts(from)).toEqual(priorAttempts);
  });
  it('a customer unknown to Waaiio learns only the name and the public link', async () => {
    const { shop } = await movedShop(), from = customer();
    const [reply] = await text(SHARED, from, shop.code);
    expect(reply.text).not.toMatch(/wa\.me|\+?\d{8,}/);
    expect(reply.number).toBe(SHARED.pid);
  });
  it('a code that is not a shop\'s is searched as before', async () => {
    await movedShop();
    const out = texts(await text(SHARED, customer(), 'NOSUCHSHOPCODE77'));
    expect(out.join()).not.toContain('own WhatsApp number');
  });
});

describe('who never gets the reply', () => {
  it('a phone the shop blocked: silence', async () => {
    const { shop } = await movedShop(), from = customer();
    await q('INSERT INTO blocked_phones (business_id, phone) VALUES ($1, $2)', [shop.id, from]);
    expect(await text(SHARED, from, shop.code)).toEqual([]);
    expect(await sessions(from)).toEqual([]);
  });
  it('a phone on the shop\'s old list: silence', async () => {
    const from = customer();
    const { shop } = await movedShop({ metadata: JSON.stringify({ blocked_phones: [`+${from}`] }) });
    expect(await text(SHARED, from, shop.code)).toEqual([]);
  });
  it('a phone on the shop\'s old list without the plus: silence', async () => {
    const from = customer();
    const { shop } = await movedShop({ metadata: JSON.stringify({ blocked_phones: [from] }) });
    expect(await text(SHARED, from, shop.code)).toEqual([]);
  });
  it('a phone another shop blocked still gets it', async () => {
    const { shop } = await movedShop(), other = await makeShop(), from = customer();
    await q('INSERT INTO blocked_phones (business_id, phone) VALUES ($1, $2)', [other.id, from]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
  });
  it('a customer Waaiio suspended: only the neutral reply', async () => {
    const { shop } = await movedShop(), from = customer();
    await q(`INSERT INTO customer_suspensions (phone, reason, suspended_by) VALUES ($1, 'test', $2)`, [from, shop.owner])
      .catch(async () => { await q(`INSERT INTO profiles (id) VALUES ($1) ON CONFLICT DO NOTHING`, [shop.owner]); await q(`INSERT INTO customer_suspensions (phone, reason, suspended_by) VALUES ($1, 'test', $2)`, [from, shop.owner]); });
    const out = texts(await text(SHARED, from, shop.code));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/isn't available for this number/);
    expect(await text(SHARED, from, shop.code)).toEqual([]);
  });
  it('a shop whose messaging is suspended keeps today\'s text', async () => {
    const { shop } = await movedShop(), from = customer();
    await q('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [shop.id]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([UNAVAILABLE]);
    await expectPlatform(from);
  });
  it('a shop that is not active keeps today\'s text', async () => {
    const { shop } = await movedShop(), from = customer();
    await q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [shop.id]);
    expect(texts(await text(SHARED, from, shop.code)).join()).not.toContain('own WhatsApp number');
  });
});

describe('a blocked own number', () => {
  const blockedText = (shop: Shop) => `${shop.name}'s WhatsApp isn't working right now. Please try again later.`;
  it('Meta blocked it: the blocked text, as Waaiio, once in 24 hours; cleared, the normal reply', async () => {
    const { shop, own } = await movedShop(), from = customer();
    await q(`INSERT INTO own_number_health (channel_id, business_id, status) VALUES ($1, $2, 'blocked')`, [own.id, shop.id]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([blockedText(shop)]);
    await expectPlatform(from);
    expect(await text(SHARED, from, shop.code)).toEqual([]);
    await q(`UPDATE own_number_health SET status = 'ok' WHERE channel_id = $1`, [own.id]);
    expect(texts(await text(SHARED, customer(), shop.code))).toEqual([movedText(shop)]);
  });
  it.each(['is_active = false', `connection_status = 'disconnected'`])('its number has %s: the blocked text, never a dead link', async change => {
    const { shop, own } = await movedShop(), from = customer();
    await q(`UPDATE whatsapp_channels SET ${change} WHERE id = $1`, [own.id]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([blockedText(shop)]);
    expect(await sessions(from)).toEqual([]);
  });
});

describe('a chat that was going on when the shop connected', () => {
  it('goes on, on the shared number, as the shop', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    const [chat] = await shopSessions(from, shop);
    await connect(shop);
    const before = (await attempts(from)).length;
    const out = await next(SHARED, from, sent);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(o => o.number === SHARED.pid)).toBe(true);
    expect(texts(out).join()).not.toMatch(/own WhatsApp number|selection changed/);
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([chat.id]);
    const after = (await attempts(from)).slice(before);
    expect(after.every(a => a.business_id === shop.id && a.channel_id === SHARED.id && a.payer === null)).toBe(true);
  });
  it('its buttons still work', async () => {
    const shop = await makeShop(), from = customer();
    const first = await text(SHARED, from, shop.code);
    const id = first.flatMap(f => f.ids)[0];
    await connect(shop);
    const out = await tap(SHARED, from, id ?? 'menu', first[0]?.ids.length > 3 ? 'list' : 'button');
    expect(texts(out).join()).not.toMatch(/own WhatsApp number|selection changed/);
    expect(await shopSessions(from, shop)).toHaveLength(1);
  });
  it('a message held while the language was picked is answered by the shop', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await q(`UPDATE bot_sessions SET session_data = session_data || '{"_pending_first_message":"what do you offer"}' WHERE whatsapp_number = $1`, [from]);
    const [chat] = await shopSessions(from, shop);
    await connect(shop);
    const before = (await attempts(from)).length;
    const out = await tap(SHARED, from, 'lang_pick_en', 'list');
    expect(out.length).toBeGreaterThan(1); // the confirmation, and the answer
    expect(texts(out).join()).not.toMatch(/own WhatsApp number|selection changed/);
    expect((await attempts(from)).slice(before).every(a => a.business_id === shop.id)).toBe(true);
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([chat.id]);
  });
  it.each(['end chat', 'menu'])('in a staff chat, "%s" ends it and gets the reply', async words => {
    const shop = await makeShop(), from = await chatting(shop);
    await q(`UPDATE bot_sessions SET current_step = 'chat_handoff' WHERE whatsapp_number = $1`, [from]);
    await connect(shop);
    expect(texts(await text(SHARED, from, words)).join()).not.toContain(LOOP);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('ends after 24 hours; the code then gets the reply, and the old session is not used', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await connect(shop);
    await q(`UPDATE bot_sessions SET created_at = created_at - interval '26 hours', expires_at = now() + interval '1 day' WHERE whatsapp_number = $1`, [from]);
    await ageConnect(shop, '25 hours');
    const before = (await attempts(from)).length;
    expect(texts(await text(SHARED, from, 'menu')).join()).not.toContain(shop.name);
    expect((await attempts(from)).slice(before).every(a => a.business_id === null)).toBe(true);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
  });
  it('a code ends it and gets the reply (no second chat)', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await connect(shop);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
    expect(await text(SHARED, from, shop.code)).toEqual([]); // silent, not the old loop
  });
  it('Hi ends it and gets the reply', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await connect(shop);
    let out = await text(SHARED, from, 'Hi');
    if (out.some(o => o.ids.includes('restart_yes'))) out = await tap(SHARED, from, 'restart_yes');
    expect(texts(out)).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('mid-flow, Hi asks first; "start over" then gets the reply', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await q(`UPDATE bot_sessions SET current_step = 'select_date' WHERE whatsapp_number = $1 AND business_id = $2`, [from, shop.id]);
    await connect(shop);
    expect((await text(SHARED, from, 'Hi')).flatMap(o => o.ids)).toContain('restart_yes');
    expect(texts(await tap(SHARED, from, 'restart_yes'))).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('the reply is Waaiio\'s even after the shop was bound to the sender in the same message', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await connect(shop);
    const before = (await attempts(from)).length;
    await text(SHARED, from, shop.code);
    expect((await attempts(from)).slice(before)).toMatchObject([{ business_id: null, attempt_scope: 'platform', channel_id: SHARED.id }]);
  });
});

describe('buttons and lists on old messages', () => {
  /** The chat is over; the shop connected more than a day ago. */
  async function old() {
    const shop = await makeShop(), from = await chatting(shop), theirs = lastTo(from);
    const own = await connect(shop);
    await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    await ageConnect(shop, '25 hours');
    return { shop, from, own, theirs };
  }
  it.each([['i_paid', 'button'], ['service_0e2f', 'list'], ['continue', 'button'], ['lang_yes', 'button']] as const)('%s (%s): the reply, once, as Waaiio', async (id, kind) => {
    const { shop, from, theirs } = await old();
    const before = (await attempts(from)).length;
    expect(texts(await tap(SHARED, from, id, kind, theirs))).toEqual([movedText(shop)]);
    expect((await attempts(from)).slice(before)).toMatchObject([{ business_id: null, attempt_scope: 'platform' }]);
    expect(await tap(SHARED, from, id, kind, theirs)).toEqual([]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('"View Options" and "My orders" that name the shop: the reply, nothing billed to the shop', async () => {
    for (const id of ['menu', 'pc_options', 'pc_history:orders', 'pc_history:bookings', 'pc_history:giving']) {
      const { shop, from } = await old();
      const before = (await attempts(from)).length;
      expect([id, texts(await tap(SHARED, from, `${id}:${shop.id}`))]).toEqual([id, [movedText(shop)]]);
      expect((await attempts(from)).slice(before).every(a => a.business_id === null)).toBe(true);
      expect(await shopSessions(from, shop)).toEqual([]);
    }
  });
  it('a button naming a moved shop this customer never used tells them nothing about it', async () => {
    const { shop: other } = await movedShop(), { from } = await old();
    expect(texts(await tap(SHARED, from, `menu:${other.id}`)).join()).not.toContain(other.name);
  });
  it('while a directory search is open', async () => {
    const { shop, from, theirs } = await old();
    await text(SHARED, from, 'directory');
    expect(texts(await tap(SHARED, from, 'i_paid', 'button', theirs))).toEqual([movedText(shop)]);
  });
  it.each(['dir_find', 'dir_categories', 'stop_merchant', 'biz_0', 'pc_again'])('Waaiio\'s own button %s is not taken for the shop\'s', async id => {
    const { from, theirs } = await old();
    expect(texts(await tap(SHARED, from, id, 'button', theirs)).join()).not.toContain('own WhatsApp number');
  });
  it('typed words are not taken for the shop\'s', async () => {
    const { from } = await old();
    expect(texts(await text(SHARED, from, 'good morning')).join()).not.toContain('own WhatsApp number');
  });
  it('a blocked phone taps: silence; a messaging-suspended shop: today\'s text', async () => {
    const a = await old();
    await q('INSERT INTO blocked_phones (business_id, phone) VALUES ($1, $2)', [a.shop.id, a.from]);
    expect(await tap(SHARED, a.from, 'i_paid', 'button', a.theirs)).toEqual([]);
    const b = await old();
    await q('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [b.shop.id]);
    expect(texts(await tap(SHARED, b.from, 'i_paid', 'button', b.theirs))).toEqual([UNAVAILABLE]);
    const c = await old();
    await q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [c.shop.id]);
    expect(texts(await tap(SHARED, c.from, 'i_paid', 'button', c.theirs))).toEqual([UNAVAILABLE]);
  });
  it('the shop cannot be read: "try again shortly", as Waaiio, nothing started', async () => {
    const { shop, from, theirs } = await old();
    const before = (await attempts(from)).length;
    failRead = (table, cols) => table === 'businesses' && cols.startsWith('id, name, bot_code, wa_method');
    expect(texts(await tap(SHARED, from, 'i_paid', 'button', theirs))).toEqual(['Business selection is temporarily unavailable. Please try again shortly.']);
    expect((await attempts(from)).slice(before)).toMatchObject([{ business_id: null, attempt_scope: 'platform' }]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('"Go back" to the shop', async () => {
    const { shop, from } = await old();
    expect(texts(await tap(SHARED, from, 'go_back_biz'))).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('"Yes" to a free waitlist spot: the reply, and no chat with the shop on the shared number', async () => {
    const { shop, from } = await old();
    await q(`INSERT INTO waitlist_entries (business_id, customer_phone, customer_name, status, notified_at) VALUES ($1, $2, 'Ada', 'notified', now())`, [shop.id, `+${from}`]);
    expect(texts(await text(SHARED, from, 'yes'))).toContain(movedText(shop));
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it.each(['last chose this shop', 'last chose another shop'])('a saved-card menu button does not touch the chat on the own number (customer %s)', async last => {
    const { shop, from, own } = await old();
    if (last === 'last chose another shop') {
      await text(SHARED, from, (await makeShop()).code);
      await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    }
    await text(own, from, 'Hi');
    const [chat] = await shopSessions(from, shop);
    const payment = await paidAt(shop, from);
    expect(texts(await tap(SHARED, from, `savedcard_menu:${payment}`))).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([chat]);
  });
});

describe.each(['own number connected', 'older dedicated number, mode off', 'another shared number', 'nothing moved'] as const)('tapping another shop, when the shop last chosen: %s', how => {
  beforeAll(() => setMode(how === 'own number connected' ? 'everyone' : 'off'));
  afterAll(() => setMode('everyone'));
  const answers = how === 'own number connected' || how === 'older dedicated number, mode off';
  /** Used both shops on the shared number, A last; A has moved; no chat is open. */
  async function usedBoth(reply: 'owed' | 'used') {
    const B = await makeShop(), A = await makeShop(), from = await chatting(B);
    await withProfile(from);
    await text(SHARED, from, A.code);
    await endChats(from);
    if (how === 'own number connected') await connect(A);
    if (how === 'older dedicated number, mode off') await olderMoved(A);
    if (how === 'another shared number') await q('UPDATE businesses SET assigned_channel_id = $2 WHERE id = $1', [A.id, SHARED2.id]);
    if (reply === 'used') { await text(SHARED, from, A.code); await endChats(from); }
    return { A, B, from };
  }
  /** B's chat is open and bound here, answered as B from the shared number; A was not named, and its reply is still owed. */
  async function opensB(x: { A: Shop; B: Shop; from: string }, reply: 'owed' | 'used', run: () => Promise<Sent[]>) {
    const before = (await attempts(x.from)).length;
    const out = await run();
    expect(texts(out).join()).not.toMatch(/own WhatsApp number|isn't working right now|selection changed/);
    expect(out.length).toBeGreaterThan(0);
    expect((await attempts(x.from)).slice(before).every(a => a.business_id === x.B.id && a.channel_id === SHARED.id)).toBe(true);
    const [chat] = await shopSessions(x.from, x.B);
    expect(chat.current_step).toBe('select_capability');
    expect((await rpc<{ session: { id: string } | null }>('get_shared_conversation', { p_phone: x.from, p_channel_id: SHARED.id })).session?.id).toBe(chat.id);
    const more = await next(SHARED, x.from, out); // and B's own buttons work
    expect(texts(more).join()).not.toMatch(/own WhatsApp number|selection changed/);
    expect((await shopSessions(x.from, x.B)).map(c => c.id)).toEqual([chat.id]);
    await endChats(x.from);
    if (answers) expect(texts(await text(SHARED, x.from, x.A.code))).toEqual(reply === 'owed' ? [movedText(x.A)] : []);
  }
  /** The bot opens B's menu without choosing B on this number (main too). What is tapped in it is answered as if nothing had moved: never A's words, never silence, and the way back to B works. */
  async function unboundB(x: { A: Shop; B: Shop; from: string }, reply: 'owed' | 'used', run: () => Promise<Sent[]>) {
    const menu = await run();
    expect(texts(menu).join()).not.toMatch(/own WhatsApp number|isn't working right now|selection changed/);
    const ids = menu.flatMap(o => o.ids);
    expect(ids.length).toBeGreaterThan(1);
    let out: Sent[] = [];
    for (const [id, kind] of [[ids[0], 'button'], [ids[0], 'list'], [ids[1], 'list'], [ids[1], 'button']] as const) {
      out = await tap(SHARED, x.from, id, kind, menu.at(-1));
      expect(out.length).toBeGreaterThan(0);
      expect(texts(out).join()).not.toMatch(/own WhatsApp number|isn't working right now|selection changed/);
    }
    const back = out.flatMap(o => o.ids).find(id => id.includes(x.B.id)); // Waaiio's answer offers B
    expect(back).toBeTruthy();
    await opensB(x, reply, () => tap(SHARED, x.from, back!));
  }
  describe.each(['owed', 'used'] as const)('reply %s', reply => {
    it('a "yes" to its waitlist spot, then its menu', async () => {
      const x = await usedBoth(reply);
      await q(`INSERT INTO waitlist_entries (business_id, customer_phone, customer_name, status, notified_at) VALUES ($1, $2, 'Ada', 'notified', now())`, [x.B.id, `+${x.from}`]);
      await unboundB(x, reply, () => text(SHARED, x.from, 'yes'));
    });
    it('"Back to menu" to it, then its menu', async () => {
      const x = await usedBoth(reply);
      await q('DELETE FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2', [x.from, x.A.id]);
      await unboundB(x, reply, () => tap(SHARED, x.from, 'go_back_biz'));
    });
    it.each(['button', 'list'] as const)('a past shop after Hi, as a %s', async kind => {
      const x = await usedBoth(reply);
      await text(SHARED, x.from, 'Hi');
      await opensB(x, reply, () => tap(SHARED, x.from, `dir_biz_${x.B.id}`, kind));
    });
    it.each(['button', 'list'] as const)('a search result, as a %s', async kind => {
      const x = await usedBoth(reply);
      await text(SHARED, x.from, 'directory');
      const found = (await text(SHARED, x.from, x.B.name.split(' ')[0])).flatMap(o => o.ids).find(id => id.includes(x.B.id));
      expect(found).toBeTruthy();
      await opensB(x, reply, () => tap(SHARED, x.from, found!, kind));
    });
    it.each(['button', 'list'] as const)('a name suggestion, as a %s', async kind => {
      const x = await usedBoth(reply);
      const offered = (await text(SHARED, x.from, x.B.name.slice(0, -1))).flatMap(o => o.ids);
      expect(offered).toContain('biz_0');
      await opensB(x, reply, () => tap(SHARED, x.from, 'biz_0', kind));
    });
    it.each(['menu', 'pc_options'])('its next steps, %s', async id => {
      const x = await usedBoth(reply);
      await opensB(x, reply, () => tap(SHARED, x.from, `${id}:${x.B.id}`));
    });
    it('its card menu', async () => {
      const x = await usedBoth(reply);
      const payment = await paidAt(x.B, x.from);
      // With A moved it opens like View Options; otherwise, as on main, without being chosen here.
      await (answers ? opensB : unboundB)(x, reply, () => tap(SHARED, x.from, `savedcard_menu:${payment}`));
    });
    it('"Go back" with no shop to go back to: the greeting', async () => {
      const x = await usedBoth(reply);
      await q('DELETE FROM bot_sessions WHERE whatsapp_number = $1', [x.from]);
      const out = await tap(SHARED, x.from, 'go_back_biz');
      expect(out.length).toBeGreaterThan(0);
      expect(texts(out).join()).not.toContain('own WhatsApp number');
      if (answers) expect(texts(await text(SHARED, x.from, x.A.code))).toEqual(reply === 'owed' ? [movedText(x.A)] : []);
    });
    it('typed code and name', async () => {
      const x = await usedBoth(reply);
      await opensB(x, reply, () => text(SHARED, x.from, x.B.code));
      const y = await usedBoth(reply);
      await opensB(y, reply, () => text(SHARED, y.from, y.B.name));
    });
  });
  it.each(['bookings', 'orders'])('my %s of the other shop, and the rows and Back in it', async kind => {
    const x = await usedBoth('owed');
    const user = await withProfile(x.from);
    const ref = `R${randomUUID().slice(0, 8)}`;
    const id = await one<string>(kind === 'bookings'
      ? `INSERT INTO bookings (business_id, user_id, guest_phone, reference_code, date, time, party_size, status) VALUES ($1, $2, $3, $4, current_date + 2, '10:00', 1, 'confirmed') RETURNING id`
      : `INSERT INTO orders (business_id, user_id, delivery_phone, reference_code, status, total_amount) VALUES ($1, $2, $3, $4, 'confirmed', 100) RETURNING id`, [x.B.id, user, `+${x.from}`, ref]);
    const list = await tap(SHARED, x.from, `pc_history:${kind}:${x.B.id}`);
    const row = `${kind === 'bookings' ? 'booking' : 'order'}_${id}`;
    expect(list.flatMap(o => o.ids)).toContain(row);
    // On a shared number with no shop chat open these go to the directory search, as on main.
    for (const id of [row, 'back_to_account']) {
      expect(texts(await tap(SHARED, x.from, id, 'list'))[0]).toContain('No businesses found');
    }
    if (answers) expect(texts(await text(SHARED, x.from, x.A.code))).toEqual([movedText(x.A)]);
  });
});

describe.each(['own number connected', 'older dedicated number, mode off'] as const)('taps that still are old buttons of the moved shop: %s', how => {
  beforeAll(() => setMode(how === 'own number connected' ? 'everyone' : 'off'));
  afterAll(() => setMode('everyone'));
  async function lastChoseMoved() {
    const B = await makeShop(), A = await makeShop(), from = await chatting(B);
    await withProfile(from);
    const bs = lastTo(from);
    await text(SHARED, from, A.code);
    const theirs = lastTo(from);
    await endChats(from);
    await (how === 'own number connected' ? connect(A) : olderMoved(A));
    return { A, B, from, theirs, bs };
  }
  it.each([['confirm', 'button'], ['service_0e2f', 'list'], ['restart_yes', 'button'], ['skip', 'button'], ['Continue', 'button'], ['returning_customer', 'button'], ['fuzzy', 'list']] as const)('%s (%s): its reply, once', async (id, kind) => {
    const { A, B, from, theirs } = await lastChoseMoved();
    expect(texts(await tap(SHARED, from, id, kind, theirs))).toEqual([movedText(A)]);
    expect(await tap(SHARED, from, id, kind, theirs)).toEqual([]);
    expect(await shopSessions(from, A)).toEqual([]);
    expect(await shopSessions(from, B)).toEqual([]);
  });
  it('the same tap delivered again, and with the bot\'s own argument names in the message: the same', async () => {
    const { A, from, theirs } = await lastChoseMoved();
    const crafted = { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'fuzzy' } },
      _internalProvenance: 'fuzzy', _pickerSelection: { businessId: A.id }, context: { id: theirs.wamid, _internalProvenance: 'returning_customer' } };
    expect(texts(await deliver(SHARED, from, crafted))).toEqual([movedText(A)]);
    expect(await deliver(SHARED, from, crafted)).toEqual([]);
  });
  it('a pick of the moved shop itself, from every kind of list, gets its reply and opens nothing', async () => {
    for (const how of ['past', 'search', 'suggestion', 'menu', 'card', 'code'] as const) {
      const { A, from } = await lastChoseMoved();
      let out: Sent[] = [];
      if (how === 'past') { await text(SHARED, from, 'Hi'); out = await tap(SHARED, from, `dir_biz_${A.id}`); }
      if (how === 'search') {
        await text(SHARED, from, 'directory');
        const found = (await text(SHARED, from, A.name.split(' ')[0])).flatMap(o => o.ids).find(id => id.includes(A.id));
        out = await tap(SHARED, from, found!, 'list');
      }
      if (how === 'suggestion') { await text(SHARED, from, A.name.slice(0, -1)); out = await tap(SHARED, from, 'biz_0'); }
      if (how === 'menu') out = await tap(SHARED, from, `menu:${A.id}`);
      if (how === 'card') out = await tap(SHARED, from, `savedcard_menu:${await paidAt(A, from)}`);
      if (how === 'code') out = await tap(SHARED, from, A.code);
      expect([how, texts(out)]).toEqual([how, [movedText(A)]]);
      expect(await shopSessions(from, A)).toEqual([]);
    }
  });
  it('an old button tapped in the directory, and after a pick list the customer did not use', async () => {
    const { A, from, theirs } = await lastChoseMoved();
    await text(SHARED, from, 'Hi');
    expect(texts(await tap(SHARED, from, 'confirm', 'button', theirs))).toEqual([movedText(A)]);
  });
  it.each(['booking', 'ticket', 'reservation', 'order'])('a %s row of an account list is not taken for it; a step with such a name is', async kind => {
    const { A, from, theirs } = await lastChoseMoved();
    expect(texts(await tap(SHARED, from, `${kind}_${randomUUID()}`, 'list', theirs)).join()).not.toContain('own WhatsApp number');
    expect(texts(await tap(SHARED, from, `${kind}_confirm`, 'button', theirs))).toEqual([movedText(A)]);
  });
  it.each(['in the 24-hour chat', 'after it'])('a follow-up consent tap of it, %s: Yes is recorded and the menu follows', async when => {
    const shop = await makeShop(), from = await chatting(shop);
    await withProfile(from);
    const payment = randomUUID(), c = await pool.connect();
    try {
      await c.query('SET session_replication_role = replica'); // only these fixture rows
      await c.query(`INSERT INTO payments (id, user_id, business_id, amount, gateway, status, gateway_reference, paid_at, confirmation_sent_at, metadata) VALUES ($1, $2, $3, 100, 'paystack', 'success', $4, now(), now(), '{"payment_origin":"connect"}')`, [payment, randomUUID(), shop.id, payment]);
      await c.query(`INSERT INTO payment_confirmation_deliveries (payment_id, attempt_source, delivery_status, meta_message_id) VALUES ($1, 'webhook_stage3', 'delivered', $2)`, [payment, `c-${payment}`]);
    } finally { await c.query('SET session_replication_role = origin'); c.release(); }
    const { startTransactionFollowup } = await import('@/lib/bot/transaction-followups');
    const { resumePaidTransactionFollowup } = await import('@/lib/payments/transaction-followup');
    await startTransactionFollowup(service as never, { completionKey: `payment:${payment}`, businessId: shop.id, phone: `+${from}`, channelId: SHARED.id, kind: 'ordering', paymentId: payment, waitForCard: true });
    await resumePaidTransactionFollowup(service as never, payment);
    const yes = sent.flatMap(x => x.ids).find(id => id.startsWith('txupdates_yes'));
    expect(yes).toBeTruthy();
    await (how === 'own number connected' ? connect(shop) : olderMoved(shop));
    if (when === 'after it') { await ageConnect(shop, '25 hours'); await endChats(from); }
    const out = await tap(SHARED, from, yes!);
    expect(texts(out).join()).not.toContain('own WhatsApp number');
    expect(out.flatMap(x => x.ids)).toContain(`menu:${shop.id}`);
    expect(await one('SELECT response FROM transaction_followups WHERE payment_id = $1', [payment])).toBe('yes');
  });
  describe('a tap that is not provably its own is answered exactly as if nothing had moved, first and again', () => {
    const IDS: [string, (B: Shop, payment: string) => string][] = [
      ['a menu choice', () => 'cap_scheduling'], ['confirm', () => 'confirm'], ['I have paid', () => 'i_paid'], ['I have paid, naming a payment', (_B, p) => `i_paid_ref:${p}`],
      ['new link', () => 'get_new_link'], ['survey', () => 'survey_start'], ['poll', () => 'poll_vote_0'], ['recurring offer', (_B, p) => `recurring_yes:${p}`],
      ['cancel booking', () => 'cancel_booking'], ['account item', () => 'acct_bookings'], ['language', () => 'lang_pick_en'], ['unknown', () => 'service_0e2f'],
      ['updates, no', () => 'updates_no'], ['updates, yes by keyword', B => `updates_yes:keyword:${B.id}`], ['updates, yes by account', B => `updates_yes:account:${B.id}`],
    ];
    const plain = (x: { A: Shop; B: Shop }, out: Sent[]) => JSON.stringify(out.map(o => [o.text, o.ids.map(id => id.replace(x.A.id, 'A-id').replace(x.B.id, 'B-id')).sort()])).replaceAll(x.A.name, 'A').replaceAll(x.B.name, 'B')
      .replaceAll(x.A.id, 'A-id').replaceAll(x.B.id, 'B-id').replaceAll(x.A.code, 'A-code').replaceAll(x.B.code, 'B-code').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]+/g, 'uuid');
    describe.each(['another shop', 'Waaiio', 'a message Meta does not name'] as const)('tapped in a message of %s', whose => {
      it.each(IDS)('%s', async (_n, make) => {
        const run = async (moves: boolean) => {
          const B = await makeShop(), A = await makeShop(), from = await chatting(B);
          await withProfile(from);
          const bs = lastTo(from);
          await text(SHARED, from, A.code);
          await endChats(from);
          if (moves) await (how === 'own number connected' ? connect(A) : olderMoved(A));
          await text(SHARED, from, 'directory');
          const on = whose === 'another shop' ? bs : whose === 'Waaiio' ? lastTo(from) : null;
          await endChats(from);
          const id = make(B, await paidAt(B, from));
          const outs = [await tap(SHARED, from, id, 'button', on), await tap(SHARED, from, id, 'list', on)];
          if (moves) {
            expect(texts(outs.flat()).join()).not.toMatch(/own WhatsApp number|isn't working right now/);
            await endChats(from);
            expect(texts(await text(SHARED, from, A.code))).toEqual([movedText(A)]); // still owed
          }
          return outs.map(o => plain({ A, B }, o));
        };
        const [unmoved, moved] = [await run(false), await run(true)];
        expect(moved).toEqual(unmoved);
        // Main answers every one of these; a language row with no chat open is the one it ignores.
        expect(unmoved.every(o => o !== '[]')).toBe(_n !== 'language');
      });
    });
    it.each(['updates_no', 'updates_yes:keyword', 'updates_yes:account'])('%s in a message of the moved shop: the updates answer, not its moved words', async id => {
      const { A, from, theirs } = await lastChoseMoved();
      const out = await tap(SHARED, from, id === 'updates_no' ? id : `${id}:${A.id}`, 'button', theirs);
      expect(out.length).toBe(1);
      expect(out[0].text).not.toContain('own WhatsApp number');
    });
    it('another shop\'s message id, and an id Waaiio never recorded, prove nothing', async () => {
      const { B, from, bs } = await lastChoseMoved();
      expect(texts(await tap(SHARED, from, 'confirm', 'button', bs)).join()).not.toContain('own WhatsApp number');
      expect(texts(await tap(SHARED, from, 'confirm', 'button', { ...bs, wamid: `wamid.${randomUUID()}` })).join()).not.toContain('own WhatsApp number');
      expect(await shopSessions(from, B)).toEqual([]);
    });
    it('the record of sent messages cannot be read: as if nothing had moved', async () => {
      const { from, theirs } = await lastChoseMoved();
      failRead = (table, cols) => table === 'message_send_attempts' && cols === 'id';
      const out = await tap(SHARED, from, 'confirm', 'button', theirs);
      expect(out.length).toBeGreaterThan(0);
      expect(texts(out).join()).not.toContain('own WhatsApp number');
    });
  });
  it('a pick of another shop, and the Stripe "Not now", even in a message it sent: the pick opens that shop, "Not now" does nothing', async () => {
    const x = await lastChoseMoved();
    await text(SHARED, x.from, 'Hi');
    const out = await tap(SHARED, x.from, `dir_biz_${x.B.id}`, 'button', x.theirs);
    expect(texts(out).join()).not.toContain('own WhatsApp number');
    expect(await shopSessions(x.from, x.B)).toHaveLength(1);
    const y = await lastChoseMoved();
    expect(await tap(SHARED, y.from, `stripe_pin_not_now:${await paidAt(y.A, y.from)}`, 'button', y.theirs)).toEqual([]);
    expect(texts(await text(SHARED, y.from, y.A.code))).toEqual([movedText(y.A)]);
  });
  it('a forged pick: a shop that was never offered, and one this customer never used', async () => {
    const { from } = await lastChoseMoved(), stranger = await makeShop();
    await text(SHARED, from, 'directory');
    for (const id of [`dir_biz_${stranger.id}`, `menu:${stranger.id}`, 'biz_9']) {
      const out = await tap(SHARED, from, id);
      expect(texts(out).join()).not.toContain(stranger.name);
      expect(await shopSessions(from, stranger)).toEqual([]);
    }
  });
  it('a finished chat of the moved shop, then an old button of it: its reply', async () => {
    const shop = await makeShop(), from = await chatting(shop), theirs = lastTo(from);
    await q(`UPDATE bot_sessions SET current_step = 'post_completion' WHERE whatsapp_number = $1`, [from]);
    await (how === 'own number connected' ? connect(shop) : olderMoved(shop));
    expect(texts(await tap(SHARED, from, 'service_0e2f', 'list', theirs))).toEqual([movedText(shop)]);
    if (how === 'own number connected') expect(await shopSessions(from, shop)).toEqual([]); // an older one has no 24 hours: its chat is just not used
  });
});

describe('while the 24-hour chat with the moved shop is open', () => {
  async function inChat() {
    const B = await makeShop(), from = await chatting(B), A = await makeShop();
    await withProfile(from);
    await endChats(from);
    await text(SHARED, from, A.code);
    const [chat] = await shopSessions(from, A);
    await connect(A);
    return { A, B, from, chat };
  }
  it.each(['menu', 'pc_options'])('another shop\'s %s button opens that shop', async id => {
    const { A, B, from } = await inChat();
    const out = await tap(SHARED, from, `${id}:${B.id}`);
    expect(texts(out).join()).not.toContain('own WhatsApp number');
    expect(await shopSessions(from, B)).toHaveLength(1);
    expect(texts(await text(SHARED, from, A.code))).toEqual([movedText(A)]);
  });
  it.each(['bookings', 'orders', 'giving'])('another shop\'s "my %s" button is answered as that shop, and the chat stays', async kind => {
    const { B, from, chat, A } = await inChat();
    const before = (await attempts(from)).length;
    expect(texts(await tap(SHARED, from, `pc_history:${kind}:${B.id}`)).join()).not.toContain('own WhatsApp number');
    const rows = (await attempts(from)).slice(before);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(a => a.business_id === B.id)).toBe(true);
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
  });
  it('another shop\'s card menu opens that shop, and its taps reach it', async () => {
    const { A, B, from } = await inChat(), payment = await paidAt(B, from);
    const out = await tap(SHARED, from, `savedcard_menu:${payment}`);
    const [theirs] = await shopSessions(from, B);
    const more = await next(SHARED, from, out);
    expect(texts([...out, ...more]).join()).not.toMatch(/own WhatsApp number|selection changed/);
    expect(more.length).toBeGreaterThan(0);
    expect((await shopSessions(from, B)).map(c => c.id)).toEqual([theirs.id]);
    expect((await attempts(from)).slice(-1)[0].business_id).toBe(B.id);
    await endChats(from);
    expect(texts(await text(SHARED, from, A.code))).toEqual([movedText(A)]);
  });
  it('another shop\'s "Done" says goodbye as that shop, and the 24-hour chat stays', async () => {
    const { A, B, from, chat } = await inChat(), payment = await paidAt(B, from);
    expect(texts(await tap(SHARED, from, `savedcard_done:${payment}`))).toEqual([expect.stringMatching(/^Thanks/)]);
    expect((await attempts(from)).slice(-1)[0].business_id).toBe(B.id);
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
  });
  it('the moved shop\'s own card menu stays in its chat; somebody else\'s payment does nothing to it', async () => {
    const { A, B, from, chat } = await inChat();
    expect(await tap(SHARED, from, `savedcard_menu:${await paidAt(B, customer())}`)).toEqual([]);
    const out = await tap(SHARED, from, `savedcard_menu:${await paidAt(A, from)}`);
    expect(texts(out).join()).not.toContain('own WhatsApp number');
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
  });
  it('an ordinary shop\'s open chat still ignores another shop\'s card button, as before', async () => {
    const B = await makeShop(), from = await chatting(B), A = await makeShop();
    await endChats(from);
    await text(SHARED, from, A.code);
    expect(await tap(SHARED, from, `savedcard_menu:${await paidAt(B, from)}`)).toEqual([]);
    expect(await shopSessions(from, B)).toEqual([]);
  });
  it('a next-steps button of a shop this customer never used opens nothing', async () => {
    const { from } = await inChat(), stranger = await makeShop();
    expect(texts(await tap(SHARED, from, `menu:${stranger.id}`)).join()).not.toContain(stranger.name);
    expect(await shopSessions(from, stranger)).toEqual([]);
  });
  it('an ordinary shop\'s open chat: another shop\'s next-steps button acts as the bare word there, as before', async () => {
    const B = await makeShop(), from = await chatting(B), A = await makeShop();
    await withProfile(from);
    await endChats(from);
    await text(SHARED, from, A.code);
    expect((await tap(SHARED, from, `menu:${B.id}`)).length).toBeGreaterThan(0);
    expect(await shopSessions(from, B)).toEqual([]);
    expect(await shopSessions(from, A)).toHaveLength(1);
  });
  it('the moved shop\'s own menu button, and "menu", end it with its reply', async () => {
    for (const id of ['menu', 'menu:own']) {
      const { A, from } = await inChat();
      expect(texts(await tap(SHARED, from, id === 'menu' ? id : `menu:${A.id}`))).toEqual([movedText(A)]);
      expect(await shopSessions(from, A)).toEqual([]);
    }
  });
  const ACCOUNT_STEPS = ['save_card_pin', 'verify_card_pin', 'replace_card_pin', 'payment'];
  const STEP_NAMES: Record<string, string> = { select_capability: 'its menu', collect_name: 'a free-text step', chat_handoff: 'a staff chat' };
  describe.each<[string, string, string]>([
    ['everyone', 'active', ''],
    ['off', 'active', ''],
    ['everyone', 'suspended', `UPDATE businesses SET status = 'suspended' WHERE id = $1`],
    ['everyone', 'messages paused', 'UPDATE businesses SET messaging_suspended = true WHERE id = $1'],
    ['everyone', 'on another shared number', 'reassigned'],
  ])('card buttons of another shop (mode %s, that shop %s)', (mode, state, change) => {
    afterAll(() => setMode('everyone'));
    const steps = ['select_capability', 'collect_name', 'chat_handoff', ...ACCOUNT_STEPS];
    /** In the 24-hour chat at this step; a real card offer of the other shop has arrived. */
    async function offered(step: string, kind: 'save' | 'replace' = 'save') {
      await setMode('everyone');
      const x = await inChat(), payment = await paidAt(x.B, x.from);
      await q(`UPDATE bot_sessions SET current_step = $2, session_data = session_data || $3 WHERE id = $1`,
        [x.chat.id, step === 'payment' ? 'process_payment' : step, JSON.stringify(step === 'payment' ? { _awaiting_card_pin: true } : {})]);
      const auth = { reusable: true, authorization_code: `AUTH_${payment}`, customer_code: 'CUS_x', email: 'ada@test.example', last4: '4242', brand: 'visa' };
      await q('UPDATE payments SET paid_at = now(), metadata = $2 WHERE id = $1', [payment, JSON.stringify({ payment_origin: 'platform', _inbound_channel_id: SHARED.id, _card_authorization: auth })]);
      const method = kind === 'replace' ? await one<string>(`INSERT INTO saved_payment_methods (business_id, customer_phone, gateway, authorization_code, customer_code, card_last4, card_brand, pin_hash)
        VALUES ($1, $2, 'paystack', 'AUTH_old', 'CUS_x', '1111', 'visa', 'x') RETURNING id`, [x.B.id, `+${x.from}`]) : null;
      await q(`INSERT INTO payment_saved_card_offers (payment_id, customer_phone, business_id, offer_type, state, channel_id, current_method_id, sent_at) VALUES ($1, $2, $3, $4, 'sent', $5, $6, now())`,
        [payment, `+${x.from}`, x.B.id, kind, SHARED.id, method]);
      if (change === 'reassigned') await q('UPDATE businesses SET assigned_channel_id = $2 WHERE id = $1', [x.B.id, SHARED2.id]);
      else if (change) await q(change, [x.B.id]);
      await setMode(mode);
      return { ...x, payment };
    }
    const bound = async (from: string) => (await rpc<{ session: { id: string } | null }>('get_shared_conversation', { p_phone: from, p_channel_id: SHARED.id })).session?.id;
    /** Nothing at all happened: no message, no chat with the other shop, the 24-hour chat as it was. */
    async function refused(x: Awaited<ReturnType<typeof offered>>, id: string) {
      const before = await sessions(x.from), sentBefore = (await attempts(x.from)).length;
      expect(await tap(SHARED, x.from, `${id}:${x.payment}`)).toEqual([]);
      expect(await sessions(x.from)).toEqual(before);
      expect((await attempts(x.from)).length).toBe(sentBefore);
      expect(await one('SELECT state FROM payment_saved_card_offers WHERE payment_id = $1', [x.payment])).toBe('sent');
      expect(await bound(x.from)).toBe(x.chat.id);
    }
    describe.each(steps.map((step, i) => [STEP_NAMES[step] ?? `card step ${i - 2}`, step]))('that chat at %s', (_name, step) => {
      it.each(['save_card_accept', 'save_card_decline', 'replace_card_accept', 'replace_card_decline'])('%s is refused as in any open chat, and what is typed next is ordinary words of that chat', async id => {
        const kind = id.startsWith('replace') ? 'replace' : 'save';
        const x = await offered(step, kind);
        await refused(x, id);
        if (ACCOUNT_STEPS.includes(step)) return;
        const typed = async (y: typeof x) => {
          const before = (await attempts(y.from)).length, out = await text(SHARED, y.from, 'good evening');
          const rows = (await attempts(y.from)).slice(before);
          expect(rows.some(a => a.business_id === y.B.id)).toBe(false);
          return texts(out).map(t => t.replaceAll(y.A.name, 'A').replaceAll(y.A.code, 'A-code'));
        };
        const control = await offered(step, kind);
        expect(await typed(x)).toEqual(await typed(control));
        expect(await shopSessions(x.from, x.B)).toEqual([]);
      });
      it('Done', async () => {
        const x = await offered(step);
        if (ACCOUNT_STEPS.includes(step)) return refused(x, 'savedcard_done');
        const out = await tap(SHARED, x.from, `savedcard_done:${x.payment}`);
        expect(texts(out)).toEqual(state === 'messages paused' ? [] : [expect.stringMatching(/^Thanks/)]);
        expect(await bound(x.from)).toBe(x.chat.id);
        expect(await shopSessions(x.from, x.B)).toEqual([]);
      });
      it('card menu', async () => {
        const x = await offered(step);
        if (ACCOUNT_STEPS.includes(step)) return refused(x, 'savedcard_menu');
        const before = (await attempts(x.from)).length;
        const out = await tap(SHARED, x.from, `savedcard_menu:${x.payment}`);
        const rows = (await attempts(x.from)).slice(before);
        if (state !== 'active') {
          // A menu of a shop that cannot be chosen here would be answered by the 24-hour chat.
          expect(texts(out)).toEqual(state === 'suspended' ? [UNAVAILABLE] : []);
          expect(await bound(x.from)).toBe(x.chat.id);
          expect(await shopSessions(x.from, x.B)).toEqual([]);
          return;
        }
        expect(texts(out).join()).not.toMatch(/own WhatsApp number|selection changed|exact match|No businesses found/);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(a => a.business_id === x.B.id)).toBe(true);
        const [theirs] = await shopSessions(x.from, x.B);
        expect(await bound(x.from)).toBe(theirs.id);
        const more = await next(SHARED, x.from, out);
        expect(more.length).toBeGreaterThan(0);
        expect((await attempts(x.from)).slice(-1)[0].business_id).toBe(x.B.id);
      });
    });
  });
  it.each(['its own chat mid-way', 'its own chat ended at a card step', 'a third shop at a card step', 'another customer at a card step with it'])('another shop\'s card menu opens that shop: %s', async how => {
    const { B, from } = await inChat(), payment = await paidAt(B, from);
    if (how === 'its own chat mid-way') await liveAt(B, from, 'collect_name');
    if (how === 'its own chat ended at a card step') { await liveAt(B, from, 'save_card_pin'); await q('UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1 AND business_id = $2', [from, B.id]); }
    if (how === 'a third shop at a card step') await liveAt(await makeShop(), from, 'save_card_pin');
    if (how === 'another customer at a card step with it') await liveAt(B, customer(), 'save_card_pin');
    expect((await tap(SHARED, from, `savedcard_menu:${payment}`)).length).toBeGreaterThan(0);
    const [theirs] = await shopSessions(from, B);
    expect((await rpc<{ session: { id: string } | null }>('get_shared_conversation', { p_phone: from, p_channel_id: SHARED.id })).session?.id).toBe(theirs.id);
  });
  it('another shop that is off the shared number with no number of its own: its card menu is refused, and the chat stays', async () => {
    const { A, B, from, chat } = await inChat(), payment = await paidAt(B, from);
    await q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [B.id]);
    expect(await tap(SHARED, from, `savedcard_menu:${payment}`)).toEqual([]);
    expect(await shopSessions(from, B)).toEqual([]);
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
  });
  it('another shop that has moved too: its card menu gets its reply, once, and the chat stays', async () => {
    const { A, B, from, chat } = await inChat(), payment = await paidAt(B, from);
    await connect(B);
    expect(texts(await tap(SHARED, from, `savedcard_menu:${payment}`))).toEqual([movedText(B)]);
    expect(await tap(SHARED, from, `savedcard_menu:${payment}`)).toEqual([]);
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
  });
  describe.each(['save_card_pin', 'verify_card_pin', 'replace_card_pin', 'payment'].map((step, i) => [i + 1, step] as const))('while the 24-hour chat is at card step %s', (_n, step) => {
    it.each(['menu', 'pc_options', 'pc_history:bookings'])('another shop\'s %s button does not move the choice: that chat goes on as in any open chat', async id => {
      const run = async (moved: boolean) => {
        const B = await makeShop(), from = await chatting(B), A = await makeShop();
        await withProfile(from);
        await endChats(from);
        await text(SHARED, from, A.code);
        const [chat] = await shopSessions(from, A);
        await q(`UPDATE bot_sessions SET current_step = $2, session_data = session_data || $3 WHERE id = $1`,
          [chat.id, step === 'payment' ? 'process_payment' : step, JSON.stringify(step === 'payment' ? { _awaiting_card_pin: true } : {})]);
        if (moved) await connect(A);
        const before = (await attempts(from)).length;
        const out = await tap(SHARED, from, `${id}:${B.id}`);
        expect((await attempts(from)).slice(before).some(a => a.business_id === B.id)).toBe(false);
        expect(await shopSessions(from, B)).toEqual([]);
        expect((await rpc<{ session: { id: string } | null }>('get_shared_conversation', { p_phone: from, p_channel_id: SHARED.id })).session?.id ?? null)
          .toBe((await shopSessions(from, A))[0]?.id ?? null);
        // A restart of that chat ends a 24-hour chat with the moved reply, as everywhere in it.
        return texts(out).map(t => t.replaceAll(A.name, 'A').replaceAll(B.name, 'B').replace(/^Welcome! How can I help you today\?[\s\S]*/, 'A restarts')
          .replace(/^\*A\* now has its own WhatsApp number[\s\S]*/, 'A restarts'));
      };
      expect(await run(true)).toEqual(await run(false));
    });
  });
  it('another shop\'s card menu when its own chat cannot be read, or that chat has run out', async () => {
    const { A, B, from, chat } = await inChat(), payment = await paidAt(B, from);
    failRead = (table, cols) => table === 'bot_sessions' && cols === 'id';
    expect(await tap(SHARED, from, `savedcard_menu:${payment}`)).toEqual([]);
    failRead = () => false;
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
    await liveAt(B, from, 'save_card_pin');
    await q(`UPDATE bot_sessions SET expires_at = now() - interval '1 minute' WHERE whatsapp_number = $1 AND business_id = $2`, [from, B.id]);
    expect((await tap(SHARED, from, `savedcard_menu:${payment}`)).length).toBeGreaterThan(0);
    expect((await shopSessions(from, B))[0].current_step).toBe('select_capability');
  });
  it.each(['save_card_pin', 'verify_card_pin', 'replace_card_pin'])('another shop\'s card menu while its own chat is at card step %# is refused', async step => {
    const { A, B, from, chat } = await inChat(), payment = await paidAt(B, from);
    await liveAt(B, from, step);
    expect(await tap(SHARED, from, `savedcard_menu:${payment}`)).toEqual([]);
    expect((await shopSessions(from, B))[0].current_step).toBe(step);
    expect((await shopSessions(from, A)).map(c => c.id)).toEqual([chat.id]);
  });
});

describe.each(['on', 'off'] as const)('card buttons of an ordinary shop, customer last chose a moved shop (mode %s)', mode => {
  beforeAll(() => setMode(mode === 'on' ? 'everyone' : 'off'));
  afterAll(() => setMode('everyone'));
  async function lastChoseMoved() {
    const ordinary = await makeShop(), shop = await makeShop(), from = await chatting(ordinary);
    await text(SHARED, from, shop.code);
    await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    if (mode === 'on') await connect(shop); else await olderMoved(shop);
    await ageConnect(shop, '25 hours');
    return { ordinary, shop, from, payment: await paidAt(ordinary, from) };
  }
  /** Still owed: a wrong answer would have used it up. */
  const stillOwed = async (shop: Shop, from: string) => expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
  it('the card menu opens that shop, again and again', async () => {
    const { ordinary, shop, from, payment } = await lastChoseMoved();
    for (let i = 0; i < 2; i++) {
      const before = (await attempts(from)).length;
      const out = await tap(SHARED, from, `savedcard_menu:${payment}`);
      expect(out.length).toBeGreaterThan(0);
      expect(texts(out).join()).not.toMatch(/own WhatsApp number|selection changed/);
      expect((await attempts(from)).slice(before).every(a => a.business_id === ordinary.id)).toBe(true);
      await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    }
    await stillOwed(shop, from);
  });
  it.each<[string, (s: Shop) => Promise<unknown>, RegExp | null]>([
    ['suspended', s => q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [s.id]), /^This business is currently unavailable/],
    ['messages paused', s => q('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [s.id]), null],
    ['on another shared number', s => q('UPDATE businesses SET assigned_channel_id = $2 WHERE id = $1', [s.id, SHARED2.id]), /^Welcome!/],
    ['off the shared number, its pointer still here', s => q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [s.id]), /^Welcome!/],
  ])('the card menu of a shop that is %s: the answer it always had', async (_n, change, words) => {
    const { ordinary, shop, from, payment } = await lastChoseMoved();
    await change(ordinary);
    expect(texts(await tap(SHARED, from, `savedcard_menu:${payment}`))).toEqual(words ? [expect.stringMatching(words)] : []);
    await endChats(from);
    await stillOwed(shop, from);
  });
  it.each(['save_card_pin', 'verify_card_pin', 'replace_card_pin'])('the card menu while its own chat is at card step %#: the question it always asked', async step => {
    const { ordinary, shop, from, payment } = await lastChoseMoved();
    await liveAt(ordinary, from, step);
    expect(texts(await tap(SHARED, from, `savedcard_menu:${payment}`))).toEqual([expect.stringMatching(/start over/i)]);
    expect((await shopSessions(from, ordinary))[0].current_step).toBe(step);
    await endChats(from);
    await stillOwed(shop, from);
  });
  it('"Done" says goodbye as that shop', async () => {
    const { ordinary, shop, from, payment } = await lastChoseMoved();
    const before = (await attempts(from)).length;
    expect(texts(await tap(SHARED, from, `savedcard_done:${payment}`))).toEqual([expect.stringMatching(/^Thanks/)]);
    expect((await attempts(from)).slice(before)).toMatchObject([{ business_id: ordinary.id, attempt_scope: 'business' }]);
    await stillOwed(shop, from);
  });
  it('Stripe "Not now" stays a no-op, also for the moved shop\'s own payment', async () => {
    const { shop, from, payment } = await lastChoseMoved();
    expect(await tap(SHARED, from, `stripe_pin_not_now:${payment}`)).toEqual([]);
    expect(await tap(SHARED, from, `stripe_pin_not_now:${await paidAt(shop, from)}`)).toEqual([]);
    await stillOwed(shop, from);
  });
  it.each(['save_card_accept', 'save_card_decline', 'replace_card_accept', 'replace_card_decline'])('%s is that shop\'s', async id => {
    const { shop, from, payment } = await lastChoseMoved();
    expect(texts(await tap(SHARED, from, `${id}:${payment}`)).join()).not.toContain('own WhatsApp number');
    await stillOwed(shop, from);
  });
  it('a card button of the moved shop\'s own payment gets its reply', async () => {
    const { shop, from } = await lastChoseMoved();
    expect(texts(await tap(SHARED, from, `save_card_accept:${await paidAt(shop, from)}`))).toEqual([movedText(shop)]);
    expect(await shopSessions(from, shop)).toEqual([]);
  });
  it('somebody else\'s payment in the button: nothing', async () => {
    const { ordinary, shop, from } = await lastChoseMoved();
    expect(await tap(SHARED, from, `savedcard_menu:${await paidAt(ordinary, customer())}`)).toEqual([]);
    await stillOwed(shop, from);
  });
});

describe('"loyalty", "my subscriptions" and "invoices" typed with no chat open', () => {
  async function used(query: string, shop: Shop, from: string) {
    const user = await withProfile(from);
    if (query === 'loyalty') {
      await q('INSERT INTO loyalty_points (business_id, customer_phone) VALUES ($1, $2)', [shop.id, `+${from}`]);
      await q(`INSERT INTO business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'loyalty', true)`, [shop.id]);
    } else if (query === 'invoices') {
      await q(`INSERT INTO invoices (business_id, customer_name, customer_phone, status) VALUES ($1, 'Ada', $2, 'sent')`, [shop.id, `+${from}`]);
    } else {
      await q(`INSERT INTO customer_subscriptions (business_id, user_id, customer_phone, amount, frequency) VALUES ($1, $2, $3, 10, 'monthly')`, [shop.id, user, `+${from}`]);
    }
  }
  describe.each(['loyalty', 'my subscriptions', 'invoices'])('%s', query => {
    it('the shop has moved: the reply, once, as Waaiio; no chat with it on the shared number', async () => {
      const { shop, own } = await movedShop(), from = customer();
      await used(query, shop, from);
      await text(own, from, 'Hi');
      await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
      const before = (await attempts(from)).length;
      expect(texts(await text(SHARED, from, query))).toEqual([movedText(shop)]);
      expect((await attempts(from)).slice(before)).toMatchObject([{ business_id: null, attempt_scope: 'platform', channel_id: SHARED.id }]);
      expect(await text(SHARED, from, query)).toEqual([]);
      expect(await shopSessions(from, shop)).toEqual([]);
    });
    it('an open chat on the own number is not touched', async () => {
      const { shop, own } = await movedShop(), from = customer();
      await used(query, shop, from);
      await text(own, from, 'Hi');
      const [chat] = await shopSessions(from, shop);
      expect(texts(await text(SHARED, from, query))).toEqual([movedText(shop)]);
      expect(await shopSessions(from, shop)).toEqual([chat]);
    });
    it('on the own number it is the shop\'s, as before', async () => {
      const { shop, own } = await movedShop(), from = customer();
      await used(query, shop, from);
      const out = await text(own, from, query);
      expect(texts(out).join()).not.toContain('own WhatsApp number');
    });
    it('an ordinary shop: started as before, with as many calls', async () => {
      const shop = await makeShop(), from = customer();
      await used(query, shop, from);
      await new Promise(r => setTimeout(r, 100)); log.length = 0;
      const out = await text(SHARED, from, query);
      expect(texts(out).join()).not.toContain('own WhatsApp number');
      expect((await shopSessions(from, shop)).map(x => x.current_step)).toHaveLength(1);
      // Main fbf8aec1c baseline + one Verify private-draft context read (Q25/F18c), before ordinary account routing.
      // invoices is 26, not 24, since #1573 taught the test client that PostgREST's `!inner` is a join
      // modifier and not a foreign-key name: invoice.flow.ts selects `businesses!inner(...)`, which the
      // client used to refuse, so the two reads behind it never ran here. Mutation proof: reverting that
      // one line in helpers/pg-supabase.ts puts this back to 24 and changes no other count.
      expect(calledTimes()).toBe({ loyalty: 27, 'my subscriptions': 24, invoices: 26 }[query]);
    });
  });
});

describe('STOP and START on the shared number after the shop connected', () => {
  const optedOut = (shop: Shop, from: string) => one<number>(
    `SELECT count(*)::int FROM messaging_opt_outs WHERE business_id = $1 AND phone = $2 AND resubscribed_at IS NULL`, [shop.id, `+${from}`]);
  it('in the chat that is still going on: recorded for the shop, then undone', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await connect(shop);
    expect(texts(await text(SHARED, from, 'STOP'))).toEqual([expect.stringContaining(`unsubscribed from *${shop.name}*`)]);
    expect(await optedOut(shop, from)).toBe(1);
    expect(texts(await text(SHARED, from, 'START'))).toEqual([expect.stringContaining('resubscribed')]);
    expect(await optedOut(shop, from)).toBe(0);
  });
  it('from history only: asks which shop, then records it', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await connect(shop);
    await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    const [ask] = await text(SHARED, from, 'stop');
    expect(ask.ids).toEqual(['biz_0']);
    expect(texts(await tap(SHARED, from, 'biz_0'))).toEqual([expect.stringContaining(`unsubscribed from *${shop.name}*`)]);
    expect(await optedOut(shop, from)).toBe(1);
  });
  it('a customer unknown to the shop: nothing recorded', async () => {
    const { shop } = await movedShop(), from = customer();
    expect(texts(await text(SHARED, from, 'STOP')).join()).toMatch(/not currently subscribed/);
    expect(await optedOut(shop, from)).toBe(0);
  });
  it('STOP and START on the own number work', async () => {
    const { shop, own } = await movedShop(), from = customer();
    await text(own, from, 'STOP');
    expect(await optedOut(shop, from)).toBe(1);
    await text(own, from, 'START');
    expect(await optedOut(shop, from)).toBe(0);
  });
});

describe('one chat per customer and shop, two numbers', () => {
  it('writing to the own number ends the chat from the shared number and starts a new one there', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    const [first] = await shopSessions(from, shop);
    const own = await connect(shop);
    const out = await text(own, from, 'Hello');
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(o => o.number === own.pid)).toBe(true);
    const active = await shopSessions(from, shop);
    expect(active).toHaveLength(1);
    expect(active[0].id).not.toBe(first.id);
    expect(active[0].session_data._inbound_channel_id).toBe(own.id);
    // and the shared number has no chat with the shop any more
    expect(texts(await text(SHARED, from, shop.code))).toEqual([movedText(shop)]);
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([active[0].id]);
  });
  it('a half-finished step from the shared number is not carried over', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    await q(`UPDATE bot_sessions SET current_step = 'collect_email', session_data = session_data || '{"cart":[1]}' WHERE whatsapp_number = $1 AND business_id = $2`, [from, shop.id]);
    const own = await connect(shop);
    await text(own, from, 'a@b.example');
    const [now] = await shopSessions(from, shop);
    expect(now.session_data.cart).toBeUndefined();
    expect(now.current_step).not.toBe('collect_email');
  });
  it('a chat on the own number goes on', async () => {
    const { shop, own } = await movedShop(), from = customer();
    const first = await text(own, from, 'Hi');
    const [chat] = await shopSessions(from, shop);
    const out = [...await next(own, from, first), ...await text(own, from, 'something else'), ...await next(own, from, first)];
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([chat.id]);
    // every answer is the shop's own, from its own number; never "now has its own WhatsApp number"
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(o => o.number === own.pid)).toBe(true);
    expect(texts(out).join()).not.toMatch(/own WhatsApp number|isn't working right now/);
    expect((await attempts(from)).every(a => a.business_id === shop.id && a.channel_id === own.id)).toBe(true);
  });
  it('old buttons on the own number are the shop\'s: never the reply', async () => {
    const { shop, own } = await movedShop(), from = customer();
    await text(own, from, 'Hi');
    await q(`UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1`, [from]);
    for (const id of ['i_paid', `menu:${shop.id}`, 'go_back_biz']) {
      const out = await tap(own, from, id);
      expect([id, out.length > 0]).toEqual([id, true]);
      expect(texts(out).join()).not.toContain('own WhatsApp number');
    }
  });
  it('a waitlist "yes" on one shop\'s own number does not end the customer\'s chat with the other shop', async () => {
    const { own } = await movedShop(), other = await makeShop(), from = await chatting(other);
    await q(`UPDATE bot_sessions SET current_step = 'select_date' WHERE whatsapp_number = $1`, [from]);
    const [theirs] = await shopSessions(from, other);
    await text(own, from, 'Hi'); // the newest chat, which the waitlist answer ends as before
    await q(`UPDATE bot_sessions SET current_step = 'select_capability' WHERE whatsapp_number = $1 AND business_id <> $2`, [from, other.id]);
    await q(`INSERT INTO waitlist_entries (business_id, customer_phone, customer_name, status, notified_at) VALUES ($1, $2, 'Ada', 'notified', now())`, [other.id, `+${from}`]);
    expect(texts(await text(own, from, 'yes'))[0]).toBe(`Great! Let's get you booked at *${other.name}*.`);
    expect((await shopSessions(from, other)).map(s => s.id)).toEqual([theirs.id]);
  });
  it('a chat with no recorded number goes on', async () => {
    const { shop, own } = await movedShop(), from = customer();
    const first = await text(own, from, 'Hi');
    await q(`UPDATE bot_sessions SET session_data = session_data - '_inbound_channel_id' WHERE whatsapp_number = $1`, [from]);
    const [chat] = await shopSessions(from, shop);
    await next(own, from, first);
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([chat.id]);
  });
  it('another shop\'s chat of the same customer is not touched', async () => {
    const shop = await makeShop(), other = await makeShop(), from = await chatting(other);
    const [theirs] = await shopSessions(from, other);
    const own = await connect(shop);
    await text(own, from, 'Hi');
    expect((await shopSessions(from, other)).map(s => s.id)).toEqual([theirs.id]);
  });
  it('on shared numbers nothing is ended: a shop without an own number', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    const [chat] = await shopSessions(from, shop);
    await text(SHARED2, from, 'hello there');
    expect((await shopSessions(from, shop)).map(s => s.id)).toEqual([chat.id]);
  });
  it('there can be no older session on the right number beside a newer one on another: the database keeps one per customer and shop', async () => {
    const { shop, own } = await movedShop(), from = customer();
    await text(own, from, 'Hi');
    await expect(q(`INSERT INTO bot_sessions (whatsapp_number, business_id, current_step, session_data, is_active) VALUES ($1, $2, 'greeting', '{}', true)`, [from, shop.id])).rejects.toThrow(/unique/);
    await expect(q(`INSERT INTO bot_sessions (whatsapp_number, business_id, current_step, session_data, is_active) VALUES ($1, $2, 'greeting', '{}', false)`, [from, shop.id])).rejects.toThrow(/unique/);
  });
  it('messages on both numbers at once: one active chat at the end, on the own number', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    const own = await connect(shop);
    await Promise.all([text(SHARED, from, 'menu'), text(own, from, 'Hello')]);
    await text(own, from, 'menu');
    const active = await shopSessions(from, shop);
    expect(active).toHaveLength(1);
    expect(active[0].session_data._inbound_channel_id).toBe(own.id);
  });
  it('ten messages on the own number at once leave one chat', async () => {
    const shop = await makeShop(), from = await chatting(shop);
    const own = await connect(shop);
    await Promise.all(Array.from({ length: 10 }, (_, i) => text(own, from, `Hello ${i}`)));
    const active = await shopSessions(from, shop);
    expect(active).toHaveLength(1);
    expect(active[0].session_data._inbound_channel_id).toBe(own.id);
  });
});

describe('verified global My Account shortcut and historical session recovery', () => {
  const binding = (from: string, channel: Channel) => rpc<{ version: number; business_id: string; session?: { id: string } }>(
    'get_shared_conversation', { p_phone: from, p_channel_id: channel.id });
  const start = async (shop: Shop, channel: Channel = SHARED) => {
    const from = customer(), user = await withProfile(from);
    await text(channel, from, channel === SHARED ? shop.code : 'Hi');
    const [old] = await shopSessions(from, shop);
    expect(old.session_data._inbound_channel_id).toBe(channel.id);
    return { from, user, old };
  };
  const legacy = async (shop: Shop) => {
    const { from, user, old } = await start(shop);
    await q('DELETE FROM bot_sessions WHERE id=$1', [old.id]);
    const broken = await one<string>(`INSERT INTO bot_sessions(whatsapp_number,user_id,business_id,current_step,session_data,is_active,expires_at)
      VALUES($1,$2,$3,'my_account_menu','{"active_capability":"my_account","_step_history":["my_account_menu"]}',true,now()+interval '1 hour') RETURNING id`, [from, user, shop.id]);
    expect((await binding(from, SHARED)).session).toBeNull();
    return { from, user, broken };
  };

  it('rotates a verified shared account shortcut, preserves old purchases and other shops, then reaches the real Titan prompt', async () => {
    const shop = await makeShop({ payout_mode: 'platform_managed', payment_gateway: 'paystack' });
    const { from, user, old } = await start(shop);
    const other = await makeShop();
    const unrelated = await one<string>(`INSERT INTO bot_sessions(whatsapp_number,user_id,business_id,current_step,is_active)
      VALUES($1,$2,$3,'complete',false) RETURNING id`, [from, user, other.id]);
    const pending = await one<string>(`INSERT INTO orders(business_id,user_id,bot_session_id,total_amount,status,reference_code)
      VALUES($1,$2,$3,100,'pending',$4) RETURNING id`, [shop.id, user, old.id, randomUUID().slice(0,8)]);
    const paid = await one<string>(`INSERT INTO orders(business_id,user_id,total_amount,status,reference_code)
      VALUES($1,$2,100,'confirmed',$3) RETURNING id`, [shop.id, user, randomUUID().slice(0,8)]);
    await q(`INSERT INTO payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at)
      VALUES($1,$2,$3,100,'NGN','paystack',$4,'success',now())`, [shop.id, user, paid, randomUUID()]);
    await q('UPDATE auth.users SET phone=$2,phone_confirmed_at=now() WHERE id=$1', [user, from]);
    await q("UPDATE profiles SET first_name='Synthetic',last_name='Customer' WHERE id=$1", [user]);
    await q(`INSERT INTO payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
      VALUES($1,'paystack','044','1234567890','Synthetic',now())`, [shop.id]);
    const integration = 8251, proof = 'a'.repeat(64);
    await q(`UPDATE private.dva_test_authority_664 SET business_id=$1,integration_id=$2,provider_evidence_sha256=$3,
      configured_by=$4,configured_at=now(),acceptance_sha256=$3,accepted_by=$4,accepted_at=now() WHERE singleton`, [shop.id, integration, proof, shop.owner]);
    await q('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)', [shop.id]);
    await q(`UPDATE private.dva_rollout_657 SET enabled=true,provider_domain='test',provider_integration_id=$1,provider_certified=true WHERE singleton`, [integration]);
    const previous = await one<Record<string, unknown>>('SELECT config_snapshot FROM platform_config_versions ORDER BY effective_from DESC LIMIT 1');
    await q('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())', [JSON.stringify({
      ...previous, fee_policy_enabled: true, pricing_tiers: { free: { feePercentage:3, feeFlat:0 }, growth:{feePercentage:1.5,feeFlat:0}, business:{feePercentage:1,feeFlat:0} },
    })]);
    const env = { TITAN_DVA_ENABLED:'true', WAAIIO_ENVIRONMENT:'staging', VERCEL_PROJECT_ID:'prj_h7YmC4fvpxhn429znCy34OjLZ6se',
      NEXT_PUBLIC_SUPABASE_URL:'https://tqjvrzopvtczxfxiwmnz.supabase.co', PAYSTACK_DVA_TEST_INTEGRATION_ID:String(integration),
      PAYSTACK_DVA_TEST_SECRET_KEY:['rk','test','SyntheticOnly'].join('_'), TITAN_DVA_EMAIL_HMAC_SECRET:'a'.repeat(64),
      PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET:['whsec','SyntheticOnly'].join('_') };
    const priorEnv = Object.fromEntries(Object.keys(env).map(key => [key,process.env[key]]));
    try {
      for (const [key,value] of Object.entries(env)) vi.stubEnv(key,value);
      expect(await rpc('svc_dva_eligibility',{p_business_id:shop.id,p_customer_id:user})).toMatchObject({available:true,can_enroll:true});
      const before = await binding(from, SHARED);
      const menu = await text(SHARED, from, 'my account');
      const [fresh] = await shopSessions(from, shop);
      expect(fresh.id).not.toBe(old.id);
      expect(fresh).toMatchObject({current_step:'my_account_menu',session_data:{_inbound_channel_id:SHARED.id,active_capability:'my_account'}});
      expect(await binding(from, SHARED)).toMatchObject({version:before.version+1,business_id:shop.id,session:{id:fresh.id}});
      expect(await one('SELECT id FROM bot_sessions WHERE id=$1',[unrelated])).toBe(unrelated);
      expect((await q('SELECT status,bot_session_id FROM orders WHERE id=$1',[pending]))[0]).toMatchObject({status:'pending',bot_session_id:old.id});
      const action = `dva:open:${shop.id}:${fresh.id}`;
      expect(menu.flatMap(m=>m.ids)).toContain(action);
      const reply = await tap(SHARED,from,action,'list');
      expect(texts(reply).join()).toContain("What's your email address?");
      expect(await one('SELECT count(*)::int FROM customer_virtual_accounts WHERE customer_id=$1',[user])).toBe(0);
      expect(await one('SELECT count(*)::int FROM payments WHERE order_id=$1',[pending])).toBe(0);
      const accountAgain = await text(SHARED,from,'back');
      expect(accountAgain.flatMap(m=>m.ids)).toContain('acct_back');
      await tap(SHARED,from,'acct_back','list');
      const [transactionEntry] = await shopSessions(from,shop);
      expect(transactionEntry.id).toBe(fresh.id);
      expect(transactionEntry.current_step).toBe('select_capability');
      expect((await q('SELECT status,bot_session_id FROM orders WHERE id=$1',[pending]))[0]).toMatchObject({status:'pending',bot_session_id:old.id});
    } finally {
      for (const [key,value] of Object.entries(priorEnv)) vi.stubEnv(key,value);
      await q('UPDATE private.dva_rollout_657 SET enabled=false WHERE singleton');
      await q('UPDATE private.dva_shop_enrollment_657 SET enabled=false WHERE business_id=$1',[shop.id]);
      await q('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(previous||{})]);
    }
  });

  it('rotates a verified dedicated My Account session while retaining the exact own number', async () => {
    const shop = await makeShop(), own = await olderMoved(shop);
    const { from, old } = await start(shop, own);
    const out = await text(own, from, 'my account');
    const [fresh] = await shopSessions(from, shop);
    expect(fresh.id).not.toBe(old.id);
    expect(fresh).toMatchObject({current_step:'my_account_menu',session_data:{_inbound_channel_id:own.id}});
    expect(out.some(m => m.ids.includes('acct_back'))).toBe(true);
    expect(out.every(m => m.number === own.pid)).toBe(true);
  });

  it('a fresh actual merchant welcome link recovers a known unbound account-only legacy row', async () => {
    const shop = await makeShop(), {from,broken} = await legacy(shop);
    const out = await text(SHARED,from,merchantEntryPrefill({id:shop.id,name:shop.name,bot_code:shop.code},false)!);
    const [fresh] = await shopSessions(from,shop);
    expect(fresh.id).not.toBe(broken);
    expect(fresh.session_data._inbound_channel_id).toBe(SHARED.id);
    expect(await binding(from,SHARED)).toMatchObject({business_id:shop.id,session:{id:fresh.id}});
    expect(out.length).toBeGreaterThan(0);
  });

  it('recovers the historical account row through the actual recent-business picker', async () => {
    const shop = await makeShop(), {from,broken} = await legacy(shop);
    const menu = await text(SHARED,from,'menu');
    const choice = `dir_biz_${shop.id}`;
    expect(menu.flatMap(m=>m.ids)).toContain(choice);
    const out = await tap(SHARED,from,choice,'list');
    const [fresh] = await shopSessions(from,shop);
    expect(fresh.id).not.toBe(broken);
    expect(fresh.session_data._inbound_channel_id).toBe(SHARED.id);
    expect(await binding(from,SHARED)).toMatchObject({business_id:shop.id,session:{id:fresh.id}});
    expect(out.length).toBeGreaterThan(0);
  });

  it('uses genuine tenantless guidance if a fresh picker selection loses its channel proof', async () => {
    const shop = await makeShop(), {from} = await legacy(shop);
    const menu = await text(SHARED,from,'menu');
    const choice = `dir_biz_${shop.id}`;
    expect(menu.flatMap(m=>m.ids)).toContain(choice);
    let changed = false;
    beforeRpc = async name => {
      if (name !== 'select_shared_conversation' || changed) return;
      changed = true;
      const [fresh] = await shopSessions(from,shop);
      await q("UPDATE bot_sessions SET session_data=session_data-'_inbound_channel_id' WHERE id=$1",[fresh.id]);
    };
    const out = await tap(SHARED,from,choice,'list');
    expect(changed).toBe(true);
    expect(texts(out)).toContain(LOOP);
    expect((await attempts(from)).at(-1)).toMatchObject({business_id:null,attempt_scope:'platform',channel_id:SHARED.id});
    expect((await binding(from,SHARED)).session?.id).not.toBe((await shopSessions(from,shop))[0].id);
  });

  it('uses admitted business service guidance for a concurrent winning selection of the same shop', async () => {
    const shop = await makeShop(), {from} = await legacy(shop);
    const previous = await one<Record<string, unknown>>('SELECT config_snapshot FROM platform_config_versions ORDER BY effective_from DESC LIMIT 1');
    await q('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify({
      ...previous, messaging_financial_gate:true, messaging_pricing:{NGN:{default_cost_minor:25,default_spend_cap_minor:100000,
        rates:{NG:{service:25,utility:25,marketing:100,'*':25}}}},
    })]);
    await q(`INSERT INTO messaging_allowances(business_id,type,amount_minor,remaining_minor,currency_code,source_ref)
      VALUES($1,'promotional',1000,1000,'NGN',$2)`,[shop.id,randomUUID()]);
    try {
      const menu = await text(SHARED,from,'menu');
      const choice = `dir_biz_${shop.id}`;
      expect(menu.flatMap(m=>m.ids)).toContain(choice);
      let won = false;
      beforeRpc = async name => {
        if (name !== 'select_shared_conversation' || won) return;
        won = true;
        const context = await rpc<{version:number,session:{id:string,version:number}}>('get_shared_conversation',{p_phone:from,p_channel_id:SHARED.id});
        const [fresh] = await shopSessions(from,shop);
        expect(await rpc('select_shared_conversation',{p_phone:from,p_channel_id:SHARED.id,p_session_id:fresh.id,
          p_expected_version:context.version,p_picker_id:context.session.id,p_picker_version:context.session.version})).toBe(true);
      };
      const out = await tap(SHARED,from,choice,'list');
      expect(won).toBe(true);
      expect(texts(out)).toContain(LOOP);
      const rows = await q(`SELECT business_id,attempt_scope,message_category,status,financial_disposition,estimated_cost_minor
        FROM message_send_attempts WHERE regexp_replace(recipient_phone,'[^0-9]','','g')=$1 ORDER BY created_at DESC LIMIT 1`,[from]);
      expect(rows[0]).toMatchObject({business_id:shop.id,attempt_scope:'business',message_category:'service',status:'accepted'});
      expect(['reserved','charged']).toContain(rows[0].financial_disposition);
    } finally {
      await q('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(previous||{})]);
    }
  });

  it('does not retire a legacy account-only row linked to a real order', async () => {
    const shop = await makeShop(), {from,user,broken} = await legacy(shop);
    const linked = await one<string>(`INSERT INTO orders(business_id,user_id,bot_session_id,total_amount,status,reference_code)
      VALUES($1,$2,$3,100,'pending',$4) RETURNING id`, [shop.id,user,broken,randomUUID().slice(0,8)]);
    await text(SHARED,from,merchantEntryPrefill({id:shop.id,name:shop.name,bot_code:shop.code},false)!);
    expect((await shopSessions(from,shop)).map(s=>s.id)).toEqual([broken]);
    expect((await binding(from,SHARED)).session).toBeNull();
    expect(await one('SELECT bot_session_id FROM orders WHERE id=$1',[linked])).toBe(broken);
  });

  it('does not adopt an unbound account row when the prior selection names a different merchant', async () => {
    const shop = await makeShop(), other = await makeShop(), {from,broken} = await legacy(shop);
    await q('UPDATE bot_conversation_bindings SET business_id=$1,version=version+1 WHERE whatsapp_number=$2 AND channel_id=$3',[other.id,from,SHARED.id]);
    await text(SHARED,from,merchantEntryPrefill({id:shop.id,name:shop.name,bot_code:shop.code},false)!);
    expect((await shopSessions(from,shop)).map(s=>s.id)).toEqual([broken]);
    expect(await binding(from,SHARED)).toMatchObject({business_id:other.id,session:null});
  });

  it('does not render the merchant account menu when the current binding changes after fresh rotation', async () => {
    const shop = await makeShop(), {from,old} = await start(shop);
    let switched = false;
    beforeRpc = async name => {
      // Menu data has been prepared and is about to persist, after fresh binding.
      if (name !== 'update_session_cas' || switched) return;
      const [active] = await shopSessions(from,shop);
      if (!active || active.id === old.id) return;
      const selected = await one<string>('SELECT session_id FROM bot_conversation_bindings WHERE whatsapp_number=$1 AND channel_id=$2',[from,SHARED.id]);
      if (selected !== active.id) return;
      switched = true;
      await q('UPDATE bot_conversation_bindings SET session_id=NULL,version=version+1 WHERE whatsapp_number=$1 AND channel_id=$2',[from,SHARED.id]);
    };
    const out = await text(SHARED,from,'my account');
    expect(switched).toBe(true);
    expect(out.some(m=>m.ids.includes('acct_back'))).toBe(false);
    expect((await binding(from,SHARED)).session).toBeNull();
  });

  it('preserves the old session when a concurrent writer changes its step before the retirement CAS', async () => {
    const shop = await makeShop(), {from,user,old} = await start(shop);
    const { rotateMerchantAccountSession } = await import('@/lib/bot/handlers/account-session-rotation');
    const snapshot = (await q<BotSession>('SELECT * FROM bot_sessions WHERE id=$1',[old.id]))[0];
    const selected = await binding(from,SHARED);
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("UPDATE bot_sessions SET current_step='complete' WHERE id=$1",[old.id]);
      await writer.query('COMMIT');
      const result = await rotateMerchantAccountSession(service as unknown as SupabaseClient, from, user, {
        channelId:SHARED.id, phoneNumberId:SHARED.pid, wabaId:'waba', kind:'shared', businessId:shop.id, sharedVersion:selected.version,
      }, snapshot);
      expect(result).toBeNull();
      expect((await q('SELECT id,current_step,is_active,version FROM bot_sessions WHERE id=$1',[old.id]))[0]).toMatchObject({
        id:old.id,current_step:'complete',is_active:true,version:snapshot.version,
      });
      expect(await one('SELECT session_id FROM bot_conversation_bindings WHERE whatsapp_number=$1 AND channel_id=$2',[from,SHARED.id])).toBe(old.id);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });

  it('preserves the inactive old session when its data changes before conditional deletion', async () => {
    const shop = await makeShop(), {from,old} = await start(shop);
    let changed = false;
    beforeRpc = async name => {
      if (name !== 'get_shared_conversation' || changed) return;
      const active = await one<boolean>('SELECT is_active FROM bot_sessions WHERE id=$1',[old.id]);
      if (active === false) {
        changed = true;
        await q("UPDATE bot_sessions SET session_data=session_data || '{\"changed\":true}'::jsonb WHERE id=$1",[old.id]);
      }
    };
    const out = await text(SHARED,from,'my account');
    expect(changed).toBe(true);
    const rows = await q('SELECT id,current_step,is_active,session_data FROM bot_sessions WHERE id=$1',[old.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({is_active:false,session_data:{changed:true}});
    expect(out.some(m=>m.ids.includes('acct_back'))).toBe(false);
    expect(await one('SELECT count(*)::int FROM bot_sessions WHERE business_id=$1 AND whatsapp_number=$2',[shop.id,from])).toBe(1);
  });

  it.each(['phone_number_id','waba_id','suspended'])('suppresses the merchant account menu if the current %s changes before output', async field => {
    const shop = await makeShop(), own = await olderMoved(shop), {from,old} = await start(shop,own);
    let changed = false;
    beforeRpc = async name => {
      if (name !== 'update_session_cas' || changed) return;
      const [active] = await shopSessions(from,shop);
      if (!active || active.id === old.id) return;
      changed = true;
      if (field === 'suspended') await q('UPDATE businesses SET messaging_suspended=true WHERE id=$1',[shop.id]);
      else await q(`UPDATE whatsapp_channels SET ${field}=$2 WHERE id=$1`,[own.id,`changed-${randomUUID()}`]);
    };
    const out = await text(own,from,'my account');
    expect(changed).toBe(true);
    expect(out.some(m=>m.ids.includes('acct_back'))).toBe(false);
  });
});

describe('#1790: a live chat the shared number cannot select', () => {
  /** A live chat with the shop, written without the shared number's stamp (or with another one). */
  const unstamped = (shop: Shop, from: string, data: Record<string, unknown> = {}, step = 'select_capability') => one<string>(`INSERT INTO bot_sessions
    (whatsapp_number, business_id, current_step, session_data, is_active, expires_at)
    VALUES ($1, $2, $4, $3, true, now() + interval '10 minutes') RETURNING id`, [from, shop.id, JSON.stringify(data), step]);
  const rowCount = (id: string) => one<number>('SELECT count(*)::int FROM bot_sessions WHERE id = $1', [id]);
  /** A booking linked to the chat (only this fixture row skips the triggers). */
  const linkBooking = async (shop: Shop, from: string, sessionId: string) => {
    const booking = randomUUID(), c = await pool.connect();
    try {
      await c.query('SET session_replication_role = replica');
      await c.query(`INSERT INTO bookings (id, business_id, user_id, guest_phone, reference_code, date, time, party_size, bot_session_id)
        VALUES ($1, $2, $3, $4, $5, current_date, '10:00', 1, $6)`, [booking, shop.id, randomUUID(), `+${from}`, `R${booking.slice(0, 8)}`, sessionId]);
    } finally { await c.query('SET session_replication_role = origin'); c.release(); }
    return booking;
  };

  it('with no stamp and nothing linked: it is freed, and the code opens a new chat stamped with this number', async () => {
    const shop = await makeShop(), from = customer(), old = await unstamped(shop, from);
    const out = await text(SHARED, from, shop.code);
    expect(out.length).toBeGreaterThan(0);
    expect(texts(out).join()).not.toContain(LOOP);
    expect(await rowCount(old)).toBe(0);
    const active = await shopSessions(from, shop);
    expect(active).toHaveLength(1);
    expect(active[0].session_data._inbound_channel_id).toBe(SHARED.id);
  });

  it('stamped with another number: that chat is real there, so it is kept as it was', async () => {
    const shop = await makeShop(), from = customer(), old = await unstamped(shop, from, { _inbound_channel_id: SHARED2.id });
    await text(SHARED, from, shop.code);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [old]))
      .toEqual([{ is_active: true, session_data: { _inbound_channel_id: SHARED2.id } }]);
  });

  it('the same customer\'s unstamped chat with another shop is not touched', async () => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    const theirs = await unstamped(other, from), old = await unstamped(shop, from);
    await text(SHARED, from, shop.code);
    expect(await rowCount(old)).toBe(0);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [theirs]))
      .toEqual([{ is_active: true, session_data: {} }]);
  });

  it('held by an unresolved staff chat: it is kept, and the staff chat still points at it', async () => {
    const shop = await makeShop(), from = customer(), old = await unstamped(shop, from);
    await q(`INSERT INTO chat_conversations (business_id, customer_phone, customer_name, status, bot_session_id, last_message_at)
      VALUES ($1, $2, 'Ada', 'open', $3, now())`, [shop.id, `+${from}`, old]);
    await text(SHARED, from, shop.code);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [old])).toEqual([{ is_active: true, session_data: {} }]);
    expect(await one<string>('SELECT bot_session_id::text FROM chat_conversations WHERE business_id = $1', [shop.id])).toBe(old);
  });

  it('holding an unfinished cart: it is kept as it was, and the customer is told about the unfinished chat (silence on main)', async () => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code); // the shared number's selection is another shop
    const cart = [{ product_id: randomUUID(), name: 'Jollof', price: 1000, quantity: 2, variant: null, variant_label: null }];
    const old = await unstamped(shop, from, { cart });
    const out = await text(SHARED, from, shop.code);
    expect(texts(out)).toEqual([UNFINISHED]);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [old])).toEqual([{ is_active: true, session_data: { cart } }]);
  });

  it('waiting for a saved-card PIN: it is kept as it was, so a later PIN reply can still continue it', async () => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code); // the shared number's selection is another shop
    const old = await unstamped(shop, from, { _awaiting_card_pin: true });
    await text(SHARED, from, shop.code);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [old])).toEqual([{ is_active: true, session_data: { _awaiting_card_pin: true } }]);
  });

  it('waiting for a bank-transfer proof: it is kept as it was, so the proof can still be sent', async () => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code);
    const data = { bank_transfer_reference: 'TRF-1790', bank_transfer_amount: 5000, _awaiting_transfer_proof: true };
    const old = await unstamped(shop, from, data, 'await_invoice_payment');
    await text(SHARED, from, shop.code);
    expect(await q('SELECT is_active, current_step, session_data FROM bot_sessions WHERE id = $1', [old]))
      .toEqual([{ is_active: true, current_step: 'await_invoice_payment', session_data: data }]);
  });

  // Every money key (lib/bot/money-in-progress.ts), each on an ordinary step so the key alone keeps the row.
  it.each(MONEY_KEYS.filter((key) => key !== '_awaiting_transfer_proof'))('holding money in progress under %s: it is kept as it was', async (key) => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code);
    const data = { [key]: key.startsWith('refund_') ? ['p1'] : 'x-1790' };
    const old = await unstamped(shop, from, data);
    await text(SHARED, from, shop.code);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [old])).toEqual([{ is_active: true, session_data: data }]);
  });

  // Every payment-waiting step, with no money key, so the step alone keeps the row.
  it.each([...PAYMENT_WAITING_STEPS, ...MONEY_STEPS])('at the money step %s: it is kept as it was', async (step) => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code);
    const old = await unstamped(shop, from, {}, step);
    await text(SHARED, from, shop.code);
    expect(await q('SELECT is_active, current_step FROM bot_sessions WHERE id = $1', [old])).toEqual([{ is_active: true, current_step: step }]);
  });

  // #1811 (Owner decision on #1799): a first-time customer, with no shop selected on the shared number yet.
  it('first-time customer, chat held by a linked booking: told about the unfinished chat, not "selection changed"', async () => {
    const shop = await makeShop(), from = customer(), old = await unstamped(shop, from);
    await linkBooking(shop, from, old);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([UNFINISHED]);
    expect(await rowCount(old)).toBe(1);
  });

  it('first-time customer, chat held by an open staff chat: told about the unfinished chat', async () => {
    const shop = await makeShop(), from = customer(), old = await unstamped(shop, from);
    await q(`INSERT INTO chat_conversations (business_id, customer_phone, customer_name, status, bot_session_id, last_message_at)
      VALUES ($1, $2, 'Ada', 'open', $3, now())`, [shop.id, `+${from}`, old]);
    expect(texts(await text(SHARED, from, shop.code))).toEqual([UNFINISHED]);
  });

  // The check behind the unfinished-chat line (Graphify 5120593288): true only for a chat that really holds something.
  describe('unfinishedChatBlocksSelection', () => {
    const blocks = async (shop: Shop, from: string, id: string) => {
      const { BotService } = await import('@/lib/bot/bot.service');
      const bot = new BotService(service as unknown as SupabaseClient, {} as never, {} as never, {} as never);
      return (bot as unknown as { unfinishedChatBlocksSelection: (f: string, b: string, c: string, s: string) => Promise<boolean> })
        .unfinishedChatBlocksSelection(from, shop.id, SHARED.id, id);
    };

    it('an unstamped chat with nothing in it: false, so no unfinished-chat line', async () => {
      const shop = await makeShop(), from = customer();
      expect(await blocks(shop, from, await unstamped(shop, from))).toBe(false);
    });

    it('an unstamped chat holding money in progress: true', async () => {
      const shop = await makeShop(), from = customer();
      expect(await blocks(shop, from, await unstamped(shop, from, { payment_reference: 'PAY-1790' }))).toBe(true);
    });

    it('a chat stamped with another number: true', async () => {
      const shop = await makeShop(), from = customer();
      expect(await blocks(shop, from, await unstamped(shop, from, { _inbound_channel_id: SHARED2.id }))).toBe(true);
    });

    it('a chat stamped with this number: false (the stamp is not the cause)', async () => {
      const shop = await makeShop(), from = customer();
      expect(await blocks(shop, from, await unstamped(shop, from, { _inbound_channel_id: SHARED.id, payment_reference: 'PAY-1790' }))).toBe(false);
    });

    it('an unstamped chat holding only linked work (a booking): true (#1811)', async () => {
      const shop = await makeShop(), from = customer(), old = await unstamped(shop, from);
      await linkBooking(shop, from, old);
      expect(await blocks(shop, from, old)).toBe(true);
    });

    it('another customer\'s chat: false, as M493 matches the phone (#1811)', async () => {
      const shop = await makeShop(), from = customer();
      expect(await blocks(shop, customer(), await unstamped(shop, from, { payment_reference: 'PAY-1811' }))).toBe(false);
    });

    it('an unstamped chat held by an open staff chat: true', async () => {
      const shop = await makeShop(), from = customer(), old = await unstamped(shop, from);
      await q(`INSERT INTO chat_conversations (business_id, customer_phone, customer_name, status, bot_session_id, last_message_at)
        VALUES ($1, $2, 'Ada', 'open', $3, now())`, [shop.id, `+${from}`, old]);
      expect(await blocks(shop, from, old)).toBe(true);
    });
  });

  it('with a booking linked to it: it is kept as it was, and a customer who chose another shop before is told about the unfinished chat, not silence', async () => {
    const shop = await makeShop(), other = await makeShop(), from = customer();
    await text(SHARED, from, other.code); // the shared number's selection is another shop
    const old = await unstamped(shop, from);
    const booking = randomUUID(), c = await pool.connect();
    try {
      await c.query('SET session_replication_role = replica'); // only this fixture row
      await c.query(`INSERT INTO bookings (id, business_id, user_id, guest_phone, reference_code, date, time, party_size, bot_session_id)
        VALUES ($1, $2, $3, $4, $5, current_date, '10:00', 1, $6)`, [booking, shop.id, randomUUID(), `+${from}`, `R${booking.slice(0, 8)}`, old]);
    } finally { await c.query('SET session_replication_role = origin'); c.release(); }
    const out = await text(SHARED, from, shop.code);
    expect(texts(out)).toEqual([UNFINISHED]);
    expect(await q('SELECT is_active, session_data FROM bot_sessions WHERE id = $1', [old])).toEqual([{ is_active: true, session_data: {} }]);
    expect(await one<string>('SELECT bot_session_id::text FROM bookings WHERE id = $1', [booking])).toBe(old);
  });
});
