/**
 * A newer completed transaction is not blocked by an older unanswered follow-up on the same chat
 * (staging 2026-12-01). Real PostgreSQL with every migration applied, so the one-prompt-per-chat unique
 * index (M534) and the saved-card offer functions (M389) are the real ones. Real modules: the follow-up
 * coordinator, the paid resume path, the Paystack card offer, opt-in eligibility, suspension and PIN checks.
 * Stubbed: the WhatsApp channel/sender only. The database client is a stand-in that turns the app's
 * Supabase calls into SQL. FAILS, never skips, without its database.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the follow-up tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m = vi.hoisted(() => ({ sent: [] as { channel: string; body: string; ids: string[] }[], onSend: null as null | ((msg: { body: string; buttons?: { id: string }[] }) => Promise<void>),
  failRead: null as null | ((table: string, kind: string, where: string) => boolean | Promise<boolean>), onRpc: null as null | ((name: string) => Promise<void>),
  onTouch: null as null | (() => Promise<void>) }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class {
  resolve(id: string) {
    const send = async (msg: { body: string; buttons?: { id: string }[]; items?: { postbackText: string }[] }) => {
      await m.onSend?.(msg);
      m.sent.push({ channel: id, body: msg.body, ids: (msg.buttons || []).map(b => b.id).concat((msg.items || []).map(i => i.postbackText)) });
      return { messageId: `wamid.${m.sent.length}` };
    };
    return { channel: { id, channel_type: 'shared', phone_number_id: 'pnid' }, sender: { sendButtons: send, sendList: send, bindBusiness: () => {} } };
  }
  async resolveByChannelIdForBusiness(id: string) { return this.resolve(id); }
  async resolveByChannelId(id: string) { return this.resolve(id); }
  async resolveByPhoneNumberId() { return null; }
} }));
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn() }) } }));

import { dismissTransactionFollowups, handleTransactionFollowupTap, recoverTransactionFollowups, releaseTransactionFollowupAfterConfirmation,
  resumeTransactionFollowupForPayment, startTransactionFollowup } from '@/lib/bot/transaction-followups';
import { resumePaidTransactionFollowup } from '@/lib/payments/transaction-followup';
import { logger } from '@/lib/logger';
import { AmbiguousSendError } from '@/lib/channels/attempt-recording';
import { handleSavedCardOfferAction } from '@/lib/payments/saved-card-offer';

type Row = Record<string, any>;
// PostgREST returns timestamps as text, not as Date.
const types = { getTypeParser: (oid: number, format?: 'text') => oid === 1184 ? (v: string) => new Date(v).toISOString() : pg.types.getTypeParser(oid, format) };
const pool = new pg.Pool({ connectionString: url, max: 12, types: types as any });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as Row[];
const val = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v);

/** The part of the app's database client these paths use. */
function from(table: string): any {
  const args: unknown[] = [], where: string[] = [], order: string[] = [];
  let kind = 'select', set = '', limit = '', conflict = '', counting = false;
  const p = (v: unknown) => { args.push(val(v)); return `$${args.length}`; };
  const run = async () => {
    if (await m.failRead?.(table, kind, where.join(' '))) return { data: null, error: { message: 'read failed', code: 'TEST' }, count: null };
    if (table === 'transaction_followups' && kind === 'update' && !set.includes('state')) await m.onTouch?.();
    const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const sql = kind === 'update' ? `UPDATE ${table} SET ${set}${w} RETURNING *`
      : kind === 'upsert' ? `INSERT INTO ${table} ${set} ON CONFLICT (${conflict}) DO NOTHING`
        : `SELECT ${counting ? 'count(*)::int AS n' : '*'} FROM ${table}${w}${order.length ? ` ORDER BY ${order.join(',')}` : ''}${limit}`;
    try {
      const rows = await q(sql, args);
      return { data: rows as Row[] | null, error: null, count: counting ? rows[0].n : null };
    } catch (e) { return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code }, count: null }; }
  };
  const b: any = {
    select: (_c?: string, o?: { head?: boolean }) => { if (o?.head) counting = true; return b; },
    update: (row: Row) => { kind = 'update'; set = Object.entries(row).map(([k, v]) => `${k} = ${p(v)}`).join(', '); return b; },
    upsert: (row: Row, o: { onConflict: string }) => {
      kind = 'upsert'; conflict = o.onConflict;
      set = `(${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(p).join(',')})`;
      return b;
    },
    in: (c: string, v: unknown[]) => { where.push(`${c}::text = ANY (${p(v)})`); return b; },
    is: (c: string) => { where.push(`${c} IS NULL`); return b; },
    not: (c: string) => { where.push(`${c} IS NOT NULL`); return b; },
    or: (expr: string) => {
      where.push(`(${expr.split(',').map(part => { const [c, op, ...v] = part.split('.'); return op === 'is' ? `${c} IS NULL` : `${c}::text = ${p(v.join('.'))}`; }).join(' OR ')})`);
      return b;
    },
    order: (c: string, o?: { ascending?: boolean }) => { order.push(`${c}${o?.ascending === false ? ' DESC' : ''}`); return b; },
    limit: (n: number) => { limit = ` LIMIT ${n}`; return b; },
    then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => run().then(ok, no),
    maybeSingle: async () => {
      const out = await run();
      if (out.error) return out;
      return out.data!.length > 1 ? { data: null, error: { code: 'PGRST116' } } : { data: out.data![0] ?? null, error: null };
    },
    single: async () => { const out = await b.maybeSingle(); return out.data || out.error ? out : { data: null, error: { code: 'PGRST116' } }; },
  };
  for (const [name, op] of [['eq', '='], ['neq', '<>'], ['gt', '>'], ['gte', '>='], ['lt', '<'], ['lte', '<=']] as const) {
    b[name] = (c: string, v: unknown) => { where.push(`${c} ${op} ${p(v)}`); return b; };
  }
  return b;
}
const db = { from, rpc: async (name: string, args: Row) => {
  const keys = Object.keys(args);
  await m.onRpc?.(name);
  try {
    const rows = await q(`SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) AS r`, Object.values(args).map(val));
    return { data: rows[0].r, error: null };
  } catch (e) { return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } }; }
} } as unknown as SupabaseClient;

const MIN = 60_000, HOUR = 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let serial = 0;
let phone = '', shared = '', otherChannel = '', shop = '', shop2 = '', customer = '';

async function makeShop(name: string): Promise<string> {
  const id = randomUUID(), owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, phone, status, assigned_channel_id)
    VALUES ($1, $2, $3, $4, 'NG', 'x', 'Lagos', '+1', 'active', $5)`, [id, name, `fu-${id}`, owner, shared]);
  return id;
}
/** A paid, confirmed Paystack transaction with a reusable card (so it earns a Save Card offer), and its follow-up row. */
async function paid(o: { shop?: string; paidAgo?: number; enrolledAgo?: number; channel?: string; card?: boolean; connect?: boolean; enrol?: boolean } = {}): Promise<string> {
  const id = randomUUID(), business = o.shop || shop;
  const metadata = { payment_origin: o.connect ? 'connect' : 'platform', ...(o.connect ? { connect: true } : {}), _inbound_channel_id: o.channel || shared,
    ...(o.card === false ? {} : { _card_authorization: { reusable: true, authorization_code: `AUTH_${id.slice(0, 8)}`, customer_code: 'CUS_x', email: 'a@b.c', last4: '4081', brand: 'visa' } }) };
  await q(`INSERT INTO payments (id, user_id, amount, gateway_reference, status, gateway, business_id, metadata, paid_at, created_at, confirmation_sent_at)
    VALUES ($1,$2,5000,$3,'success','paystack',$4,$5,$6,$6,now())`, [id, customer, `ref-${id}`, business, JSON.stringify(metadata), ago(o.paidAgo ?? 0)]);
  await q(`INSERT INTO payment_confirmation_deliveries (payment_id, attempt_source, delivery_status, meta_message_id) VALUES ($1,'webhook_stage3','delivered',$2)`, [id, `c-${id}`]);
  if (o.enrol !== false) await enrol(id, o);
  return id;
}
async function enrol(id: string, o: { shop?: string; paidAgo?: number; enrolledAgo?: number; channel?: string } = {}) {
  await startTransactionFollowup(db, { completionKey: `payment:${id}`, businessId: o.shop || shop, phone, channelId: o.channel || shared,
    kind: 'ordering', paymentId: id, waitForCard: true });
  const at = ago(o.enrolledAgo ?? o.paidAgo ?? 0);
  await q('UPDATE transaction_followups SET created_at = $2, updated_at = $2 WHERE payment_id = $1', [id, at]);
}
const resume = (payment: string) => resumePaidTransactionFollowup(db, payment);
const state = async (payment: string) => (await q('SELECT state FROM transaction_followups WHERE payment_id = $1', [payment]))[0].state as string;
const offer = async (payment: string) => (await q('SELECT * FROM payment_saved_card_offers WHERE payment_id = $1', [payment]))[0];
const setOffer = (payment: string, sql: string) => q(`UPDATE payment_saved_card_offers SET ${sql} WHERE payment_id = $1`, [payment]);
const setState = (payment: string, value: string, updated = ago(2 * HOUR)) =>
  q('UPDATE transaction_followups SET state = $2, updated_at = $3 WHERE payment_id = $1', [payment, value, updated]);
const offersFor = (payment: string) => m.sent.filter(s => s.ids.includes(`save_card_accept:${payment}`)).length;
const optIns = () => m.sent.filter(s => s.ids[0]?.startsWith('txupdates_yes:'));
const menus = () => m.sent.filter(s => s.ids.some(i => i.startsWith('menu:')));
/** The staging story so far: a paid order whose Save Card offer was sent and ignored. */
async function ignoredOffer(o: Parameters<typeof paid>[0] = {}): Promise<string> {
  const id = await paid({ paidAgo: 2 * HOUR, ...o });
  await resume(id);
  expect([await state(id), (await offer(id)).state, offersFor(id)]).toEqual(['card_active', 'sent', 1]);
  await setState(id, 'card_active', ago(o.paidAgo ?? 2 * HOUR)); // Claimed when it was paid: the cron reads it before anything newer.
  m.sent.length = 0;
  return id;
}
/** An older transaction in a given owning state, without going through its sends. */
async function older(value: string, updated?: string): Promise<string> {
  const id = await paid({ paidAgo: 2 * HOUR });
  await setState(id, value, updated);
  return id;
}
/** A free booking/order: enrolled, then its confirmation is sent. */
async function free(key = randomUUID(), business = shop): Promise<string> {
  await startTransactionFollowup(db, { completionKey: key, businessId: business, phone, channelId: shared, kind: 'ticketing', awaitingConfirmation: true });
  await releaseTransactionFollowupAfterConfirmation(db, business, key);
  return (await q('SELECT state FROM transaction_followups WHERE completion_key = $1', [key]))[0].state;
}
const consents = async () => (await q('SELECT count(*)::int n FROM customer_consents WHERE phone = ANY($1)', [[phone, phone.slice(1)]]))[0].n;
const pinSession = (business: string, step = 'save_card_pin') => q(`INSERT INTO bot_sessions (whatsapp_number, business_id, current_step, is_active, expires_at)
  VALUES ($1,$2,$3,true,now() + interval '10 minutes')`, [phone.slice(1), business, step]);
// Removed, not closed: a past chat would make the customer eligible for the updates question.
const endPin = () => q(`DELETE FROM bot_sessions WHERE whatsapp_number = $1`, [phone.slice(1)]);
const cron = async () => { m.sent.length = 0; await recoverTransactionFollowups(db, 20); return m.sent.map(s => s.ids[0]); };
const offerId = (payment: string) => `save_card_accept:${payment}`;
const followupId = async (payment: string) => (await q('SELECT id FROM transaction_followups WHERE payment_id = $1', [payment]))[0].id as string;
const optInId = async (payment: string) => `txupdates_yes:${await followupId(payment)}`;
const eligibleForOptIn = () => q(`INSERT INTO customer_profiles (business_id, phone) VALUES ($1,$2)`, [shop, phone]);
/** Meta refuses every send (proven not delivered) until lifted. */
const metaRejects = () => { m.onSend = async () => { throw new Error('(#131047) rejected'); }; };
/** A paid order that claimed its chat but whose Save Card offer Meta refused: never shown, retried by the cron. */
async function refusedOffer(o: Parameters<typeof paid>[0] = {}): Promise<string> {
  const id = await paid({ paidAgo: 2 * HOUR, ...o });
  metaRejects();
  await resume(id);
  m.onSend = null;
  expect([await state(id), (await offer(id)).state, m.sent.length]).toEqual(['card_active', 'pending', 0]);
  await setState(id, 'card_active');
  return id;
}
/** The customer taps "Not now" and, when asked, "No" to updates. */
async function answer(payment: string) {
  await handleSavedCardOfferAction(db, async () => {}, phone, null, 'save_decline', payment);
  if (await state(payment) === 'awaiting_optin') {
    await handleTransactionFollowupTap(db, { from: phone, text: `txupdates_no:${await followupId(payment)}`, messageType: 'button', channelId: shared });
  }
  expect(await state(payment)).toBe('done');
}
async function newCustomer() {
  phone = `+23480${String(Date.now()).slice(-6)}${String(serial++ % 100).padStart(2, '0')}`;
  customer = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [customer, `${customer}@test.example`]);
  await q(`INSERT INTO profiles (id, phone) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET phone = EXCLUDED.phone`, [customer, phone]);
}

beforeAll(async () => {
  for (const key of ['shared', 'other'] as const) {
    const id = randomUUID();
    await q(`INSERT INTO whatsapp_channels (id, phone_number, channel_type, phone_number_id) VALUES ($1,$2,'shared',$3)`, [id, `1${Date.now()}${key === 'shared' ? 1 : 2}`.slice(0, 18), `pn-${id}`.slice(0, 60)]);
    if (key === 'shared') shared = id; else otherChannel = id;
  }
  shop = await makeShop('BalaShop');
  shop2 = await makeShop('TestBiz');
});
afterAll(async () => { await pool.end(); });
beforeEach(async () => {
  m.sent.length = 0; m.onSend = null; m.failRead = null; m.onRpc = null; m.onTouch = null;
  // Nothing left by another test may enter this test's recovery batch.
  await q(`UPDATE transaction_followups SET state = 'done' WHERE state <> 'done'`);
  await newCustomer();
});

describe('a newer transaction takes over from an older unanswered prompt', () => {
  it('staging 2026-12-01: an ignored Save Card offer no longer blocks the next order', async () => {
    const first = await ignoredOffer();
    const second = await paid();
    await resume(second);
    expect(await state(second)).toBe('card_active');
    expect([offersFor(second), offersFor(first)]).toEqual([1, 0]);
    // The older one ends exactly as "hi" ends it: offer declined, no card change, no message, no consent.
    expect(await state(first)).toBe('done');
    expect((await offer(first)).state).toBe('declined');
    expect(m.sent).toHaveLength(1);
    expect(await consents()).toBe(0);
    expect((await q('SELECT count(*)::int n FROM saved_payment_methods WHERE customer_phone = ANY($1)', [[phone, phone.slice(1)]]))[0].n).toBe(0);
  });

  it('then the customer answers the new offer and gets the opt-in and the next-steps menu', async () => {
    await ignoredOffer();
    const second = await paid();
    await resume(second);
    await q(`INSERT INTO customer_profiles (business_id, phone) VALUES ($1,$2)`, [shop, phone]);
    await handleSavedCardOfferAction(db, async () => {}, phone, null, 'save_decline', second);
    expect(optIns()).toHaveLength(1);
    await handleTransactionFollowupTap(db, { from: phone, text: optIns()[0].ids[1], messageType: 'button', channelId: shared });
    expect(menus()).toHaveLength(1);
    expect(await state(second)).toBe('done');
  });

  it('the recovery cron frees a chat that was already stuck, and does not send twice', async () => {
    const first = await ignoredOffer();
    const second = await paid({ paidAgo: HOUR });
    await recoverTransactionFollowups(db, 20);
    await recoverTransactionFollowups(db, 20);
    expect([await state(first), await state(second)]).toEqual(['done', 'card_active']);
    expect([offersFor(first), offersFor(second)]).toEqual([0, 1]);
  });

  it('several stuck transactions: only the newest takes over, so the cron sends one offer, not a burst', async () => {
    const first = await ignoredOffer({ paidAgo: 5 * HOUR });
    const second = await paid({ paidAgo: 3 * HOUR });
    const third = await paid({ paidAgo: HOUR });
    await recoverTransactionFollowups(db, 20);
    expect([await state(first), await state(second), await state(third)]).toEqual(['done', 'waiting_card', 'card_active']);
    expect([offersFor(second), offersFor(third)]).toEqual([0, 1]);
  });

  it('a new payment that earns no card offer goes straight to its menu', async () => {
    const first = await ignoredOffer();
    const second = await paid({ card: false });
    await resume(second);
    expect([await state(first), await state(second)]).toEqual(['done', 'done']);
    expect(menus()).toHaveLength(1);
  });

  it('a new payment on a connected (Connect) account goes straight to its menu', async () => {
    const first = await ignoredOffer();
    const second = await paid({ connect: true, card: false });
    await resume(second);
    expect([await state(first), await state(second)]).toEqual(['done', 'done']);
    expect(menus()).toHaveLength(1);
  });

  it('a free transaction gets its menu', async () => {
    const first = await ignoredOffer();
    expect(await free()).toBe('done');
    expect(await state(first)).toBe('done');
    expect(menus()).toHaveLength(1);
  });

  it('works across shops on the shared number', async () => {
    const first = await ignoredOffer({ shop: shop2 });
    const second = await paid();
    await resume(second);
    expect([await state(first), await state(second), offersFor(second)]).toEqual(['done', 'card_active', 1]);
    expect((await offer(first)).state).toBe('declined');
  });

  it('an ambiguous older offer (may have arrived) is retired like a sent one', async () => {
    const first = await ignoredOffer();
    await setOffer(first, `state = 'ambiguous'`);
    const second = await paid();
    await resume(second);
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['done', 'declined', 'card_active']);
  });

  it('an accepted offer the customer abandoned more than 5 minutes ago is retired without touching the offer', async () => {
    const first = await ignoredOffer();
    await setOffer(first, `state = 'accepted', resolved_at = now() - interval '1 hour'`);
    const before = await offer(first);
    const second = await paid();
    await resume(second);
    expect([await state(first), await state(second)]).toEqual(['done', 'card_active']);
    expect(await offer(first)).toEqual(before);
  });

  it.each(['awaiting_optin', 'optin_sending', 'menu_sending'])('an older unanswered %s is retired for a paid and for a free transaction', async value => {
    const first = await older(value);
    const second = await paid();
    await resume(second);
    expect([await state(first), await state(second), offersFor(second)]).toEqual(['done', 'card_active', 1]);
    await setState(second, value);
    expect(await free()).toBe('done');
    expect(await state(second)).toBe('done');
    expect(await consents()).toBe(0);
  });

  it('a late Yes on the retired opt-in records no consent and a late Save card tap saves nothing', async () => {
    const first = await older('awaiting_optin');
    const { id } = (await q('SELECT id FROM transaction_followups WHERE payment_id = $1', [first]))[0];
    const second = await paid();
    await resume(second);
    await handleTransactionFollowupTap(db, { from: phone, text: `txupdates_yes:${id}`, messageType: 'button', channelId: shared });
    expect([await state(first), await consents()]).toEqual(['done', 0]);
    const third = await paid();
    await resume(third);
    await handleSavedCardOfferAction(db, async () => {}, phone, null, 'save_accept', second);
    expect((await offer(second)).state).toBe('declined');
    expect(await state(third)).toBe('card_active');
    expect(m.sent).toHaveLength(2);
  });

  it('two transactions completing at once: one owner, at most one offer each, and the newest wins', async () => {
    const first = await ignoredOffer();
    const second = await paid({ paidAgo: 2000 });
    const third = await paid({ paidAgo: 1000 });
    await Promise.all([resume(second), resume(third)]);
    await recoverTransactionFollowups(db, 20);
    expect(await state(first)).toBe('done');
    expect(await state(third)).toBe('card_active');
    expect(['waiting_card', 'done']).toContain(await state(second));
    expect(offersFor(second)).toBeLessThanOrEqual(1);
    expect(offersFor(third)).toBe(1);
  });

  it('a repeated webhook for the new or the old payment sends nothing again', async () => {
    const first = await ignoredOffer();
    const second = await paid();
    for (const id of [second, second, first, second, first]) await resume(id);
    expect([await state(first), await state(second), offersFor(second), m.sent.length]).toEqual(['done', 'card_active', 1, 1]);
  });
});

describe('what must not be interrupted still holds the chat', () => {
  /** The older transaction keeps the chat; nothing is sent for the newer one, now or from the cron. */
  async function expectHeld(first: string, value: string) {
    const before = await offer(first);
    const second = await paid();
    await resume(second);
    expect([await state(first), await state(second)]).toEqual([value, 'waiting_card']);
    expect(await offer(first)).toEqual(before);
    expect(m.sent).toHaveLength(0);
    return second;
  }

  it.each(['save_card_pin', 'verify_card_pin', 'replace_card_pin'])('a live %s step, even for a sent offer and even at another shop', async step => {
    const first = await ignoredOffer();
    await pinSession(shop2, step);
    await expectHeld(first, 'card_active');
    expect(await free()).toBe('ready');
  });

  it('a live PIN step when the newer payment has no card step of its own', async () => {
    const first = await ignoredOffer();
    await pinSession(shop);
    const second = await paid({ connect: true, card: false });
    await resume(second);
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['card_active', 'sent', 'waiting_card']);
  });

  it('an accepted offer within the 5-minute grace', async () => {
    const first = await ignoredOffer();
    await setOffer(first, `state = 'accepted', resolved_at = now()`);
    await expectHeld(first, 'card_active');
  });

  it.each(['pending', 'sending', 'committed'])('a %s offer (not yet shown, being sent, or being saved)', async value => {
    const first = await ignoredOffer();
    await setOffer(first, `state = '${value}'`);
    await expectHeld(first, 'card_active');
  });

  it('a claimed card step that may be about to send its offer', async () => {
    const first = await older('card_active');
    await expectHeld(first, 'card_active');
  });

  it.each(['consent_pending', 'consent_recording', 'menu_ready', 'card_resolved'])('work in progress: %s', async value => {
    const first = await older(value);
    await expectHeld(first, value);
  });

  it.each(['optin_sending', 'menu_sending'])('a send still in progress: %s', async value => {
    const first = await older(value, ago(5000));
    await expectHeld(first, value);
  });

  it('an offer being sent right now is not retired by a payment that arrives during the send', async () => {
    const first = await paid({ paidAgo: MIN });
    const second = await paid({ enrol: false });
    let during = '';
    m.onSend = async () => { m.onSend = null; await enrol(second); await resume(second); during = await state(second); };
    await resume(first);
    expect([during, (await offer(first)).state, offersFor(first), offersFor(second)]).toEqual(['waiting_card', 'sent', 1, 0]);
    await recoverTransactionFollowups(db, 20);
    expect([await state(first), await state(second), offersFor(second)]).toEqual(['done', 'card_active', 1]);
  });

  it('another number (channel) or another customer', async () => {
    const first = await ignoredOffer();
    const second = await paid({ channel: otherChannel });
    await resume(second);
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['card_active', 'sent', 'card_active']);
    phone = `${phone.slice(0, -1)}${(Number(phone.slice(-1)) + 5) % 10}`;
    await q('UPDATE profiles SET phone = $2 WHERE id = $1', [customer, phone]);
    const third = await paid();
    await resume(third);
    expect([await state(first), (await offer(first)).state]).toEqual(['card_active', 'sent']);
  });

  it('a late webhook for an older transaction never retires a newer one', async () => {
    const late = await paid({ paidAgo: 3 * HOUR });
    const newer = await ignoredOffer({ paidAgo: HOUR });
    await resume(late);
    await recoverTransactionFollowups(db, 20);
    expect([await state(newer), (await offer(newer)).state, await state(late), offersFor(late)]).toEqual(['card_active', 'sent', 'waiting_card', 0]);
  });

  it('a payment made earlier but confirmed late (enrolled after the newer one) is still the older transaction', async () => {
    const newer = await ignoredOffer({ paidAgo: HOUR });
    const late = await paid({ paidAgo: 3 * HOUR, enrolledAgo: 0 });
    await resume(late);
    expect([await state(newer), (await offer(newer)).state, await state(late)]).toEqual(['card_active', 'sent', 'waiting_card']);
  });

  it('a suspended customer: nothing is retired for, or sent to, the new transaction (#1103)', async () => {
    const first = await ignoredOffer();
    await q(`INSERT INTO customer_suspensions (phone, suspended_by, reason) VALUES ($1,$2,'abuse report')`, [phone.slice(1), customer]);
    const second = await paid();
    await resume(second);
    expect(await state(second)).toBe('done');
    expect((await offer(first)).state).toBe('sent');
    expect(m.sent).toHaveLength(0);
  });

  it('"hi" still dismisses exactly as before', async () => {
    const first = await ignoredOffer();
    const waiting = await paid({ paidAgo: HOUR });
    await dismissTransactionFollowups(db, { from: phone, channelId: shared });
    expect([await state(first), (await offer(first)).state, await state(waiting)]).toEqual(['done', 'declined', 'done']);
    expect(m.sent).toHaveLength(0);
  });

  it('an older transaction that moved on since it was read is left alone', async () => {
    const first = await older('optin_sending', ago(0));
    const { id } = (await q('SELECT id FROM transaction_followups WHERE payment_id = $1', [first]))[0];
    await dismissTransactionFollowups(db, { from: phone, channelId: shared, only: { id, state: 'card_active' } });
    await dismissTransactionFollowups(db, { from: phone, channelId: shared, only: { id: randomUUID(), state: 'optin_sending' } });
    expect(await state(first)).toBe('optin_sending');
  });

  it('a failed decline leaves the older prompt in place', async () => {
    const first = await ignoredOffer();
    await setOffer(first, `offer_type = 'save', customer_phone = '+2348000000001'`);
    const second = await paid();
    await resume(second).catch(() => {});
    expect([await state(first), await state(second)]).toEqual(['card_active', 'waiting_card']);
    await setOffer(first, `customer_phone = '${phone}'`);
  });

  it('a card answer on the owning transaction is unaffected', async () => {
    const first = await ignoredOffer();
    await resumeTransactionFollowupForPayment(db, first, { cardResolved: true });
    expect(await state(first)).toBe('done');
    expect(menus()).toHaveLength(1);
  });
});

describe('one recovery run never sends a prompt and retires it again', () => {
  it('an older offer Meta refused goes out; the newer payment waits for the next run', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    expect(await cron()).toEqual([offerId(first)]);
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['card_active', 'sent', 'waiting_card']);
    expect(await cron()).toEqual([offerId(second)]);
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['done', 'declined', 'card_active']);
    expect(await cron()).toEqual([]);
  });

  it('two payments made during a PIN step: one offer per run, the newer one next', async () => {
    const first = await paid({ paidAgo: 2 * HOUR });
    const second = await paid({ paidAgo: HOUR });
    await pinSession(shop);
    await resume(first); await resume(second);
    expect(await cron()).toEqual([]);
    await endPin();
    expect(await cron()).toEqual([offerId(first)]);
    expect([await state(first), await state(second)]).toEqual(['card_active', 'waiting_card']);
    expect(await cron()).toEqual([offerId(second)]);
    expect([await state(first), await state(second)]).toEqual(['done', 'card_active']);
    expect(await cron()).toEqual([]);
  });

  it('two payments made during a PIN step, the first offer answered: both reach their menu', async () => {
    const first = await paid({ paidAgo: 2 * HOUR });
    const second = await paid({ paidAgo: HOUR });
    expect(await cron()).toEqual([offerId(first)]);
    await answer(first);
    expect(await cron()).toEqual([offerId(second)]);
    await answer(second);
  });

  it('a card step whose lookup failed and now resolves to the opt-in: one opt-in', async () => {
    await eligibleForOptIn();
    const first = await paid({ paidAgo: 2 * HOUR, card: false });
    await setState(first, 'card_active');
    const second = await paid({ paidAgo: HOUR, card: false });
    expect(await cron()).toEqual([await optInId(first)]);
    expect([await state(first), await state(second)]).toEqual(['awaiting_optin', 'waiting_card']);
    expect(await cron()).toEqual([await optInId(second)]);
    expect([await state(first), await state(second), await consents()]).toEqual(['done', 'awaiting_optin', 0]);
  });

  it('a backlog of four behind an ignored offer: one offer per run, and each one answered before the next run reaches its menu', async () => {
    const ignored = await ignoredOffer({ paidAgo: 9 * HOUR });
    const backlog: string[] = [];
    for (const hours of [8, 6, 4, 2]) backlog.push(await paid({ paidAgo: hours * HOUR }));
    for (const next of [backlog[3], backlog[0], backlog[1], backlog[2]]) {
      expect(await cron()).toEqual([offerId(next)]);
      m.sent.length = 0;
      await answer(next);
      expect(menus()).toHaveLength(1);
    }
    expect(await state(ignored)).toBe('done');
    expect(await cron()).toEqual([]);
  });

  it('a backlog of four that nobody answers: never two prompts in a run, and the newest ends up with the chat', async () => {
    const backlog: string[] = [];
    for (const hours of [8, 6, 4, 2]) backlog.push(await paid({ paidAgo: hours * HOUR }));
    expect(await cron()).toEqual([offerId(backlog[0])]);
    expect(await cron()).toEqual([offerId(backlog[3])]);
    expect(await cron()).toEqual([]);
    expect(await Promise.all(backlog.map(state))).toEqual(['done', 'waiting_card', 'waiting_card', 'card_active']);
  });

  it('a batch too small for the chat still sends one prompt per run and reaches the newest', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    const sent: string[][] = [];
    for (let run = 0; run < 4; run++) {
      m.sent.length = 0;
      await recoverTransactionFollowups(db, 1);
      sent.push(m.sent.map(s => s.ids[0]));
    }
    expect(sent).toEqual([[offerId(first)], [offerId(second)], [], []]);
    expect(await state(second)).toBe('card_active');
  });

  it('a held transaction keeps its turn in the batch: it is moved to the back like any inspected row', async () => {
    await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    await cron();
    const { updated_at } = (await q('SELECT updated_at FROM transaction_followups WHERE payment_id = $1', [second]))[0];
    expect(Date.now() - Date.parse(updated_at)).toBeLessThan(MIN);
  });

  it('after a window in which Meta refused the prompts, the next payment still brings one offer per run', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    await resume(second);
    metaRejects();
    expect(await cron()).toEqual([]);
    m.onSend = null;
    const third = await paid();
    await resume(third);
    expect(m.sent).toHaveLength(0);
    expect(await cron()).toEqual([offerId(first)]);
    expect(await cron()).toEqual([offerId(third)]);
    expect([await state(first), await state(second), await state(third)]).toEqual(['done', 'waiting_card', 'card_active']);
  });

  it('an older offer that may have arrived in this run (ambiguous) is not retired in this run', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    m.onSend = async () => { throw new AmbiguousSendError('timeout', 'attempt'); };
    expect(await cron()).toEqual([]);
    expect([(await offer(first)).state, await state(second), await offer(second)]).toEqual(['ambiguous', 'waiting_card', undefined]);
    m.onSend = null;
    expect(await cron()).toEqual([offerId(second)]);
  });

  it('an older card step resolved earlier whose opt-in had not gone out: one opt-in', async () => {
    await eligibleForOptIn();
    const first = await older('card_resolved');
    const second = await paid({ paidAgo: HOUR });
    expect(await cron()).toEqual([await optInId(first)]);
    expect(await cron()).toEqual([offerId(second)]);
    expect([await state(first), await state(second)]).toEqual(['done', 'card_active']);
  });

  it('an abandoned accepted offer whose customer is asked for updates keeps that question for this run (#1070)', async () => {
    await eligibleForOptIn();
    const first = await ignoredOffer();
    await setOffer(first, `state = 'accepted', resolved_at = now() - interval '1 hour'`);
    const second = await paid({ paidAgo: HOUR });
    expect(await cron()).toEqual([await optInId(first)]);
    expect((await offer(first)).state).toBe('accepted');
    expect(await cron()).toEqual([offerId(second)]);
  });

  it('an opt-in sent mid-run because the customer answered the older offer is not retired in that run', async () => {
    await eligibleForOptIn();
    const first = await ignoredOffer();
    const second = await paid({ paidAgo: HOUR });
    let touches = 0;
    m.onTouch = async () => { // The second touch is the newer row's: the older one was already inspected.
      if (++touches === 2) { m.onTouch = null; await handleSavedCardOfferAction(db, async () => {}, phone, null, 'save_decline', first); }
    };
    expect(await cron()).toEqual([await optInId(first)]);
    expect([await state(first), await state(second)]).toEqual(['awaiting_optin', 'waiting_card']);
  });

  it('an older offer that an overlapping run is sending right now is not retired when it lands', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    metaRejects();
    let touches = 0;
    m.onTouch = async () => { if (++touches === 2) await setOffer(first, `state = 'sending'`); };
    m.failRead = async (table, kind, where) => { // The other run's send completes just before the older offer would be read for dismissal.
      if (touches === 2 && table === 'payment_saved_card_offers' && kind === 'select' && where.includes('customer_phone')) await setOffer(first, `state = 'sent'`);
      return false;
    };
    expect(await cron()).toEqual([]);
    expect([await state(first), await state(second), await offer(second)]).toEqual(['card_active', 'waiting_card', undefined]);
  });

  it.each(['menu_ready', 'card_resolved'])('a menu is not a prompt: an older %s row gets its menu and the newer payment its offer in the same run', async value => {
    const first = await older(value);
    const second = await paid({ paidAgo: HOUR });
    const sent = await cron();
    expect(sent).toHaveLength(2);
    expect([menus().length, sent[1]]).toEqual([1, offerId(second)]);
    expect([await state(first), await state(second)]).toEqual(['done', 'card_active']);
  });

  it('a free transaction waiting behind an offer sent in this run', async () => {
    const first = await refusedOffer();
    expect(await free()).toBe('ready');
    expect(await cron()).toEqual([offerId(first)]);
    await cron();
    expect([await state(first), menus().length]).toEqual(['done', 1]);
  });

  it('two customers in one run are independent', async () => {
    const first = await refusedOffer();
    await newCustomer();
    const stuck = await ignoredOffer();
    const next = await paid({ paidAgo: HOUR });
    const channelOther = await paid({ paidAgo: 3 * HOUR, channel: otherChannel });
    expect((await cron()).sort()).toEqual([offerId(first), offerId(next), offerId(channelOther)].sort());
    expect(await state(stuck)).toBe('done');
  });

  it('chats keep their turn: the customer waiting longest is served first', async () => {
    const longest = await paid({ paidAgo: 3 * HOUR });
    await newCustomer();
    const recent = await paid({ paidAgo: HOUR });
    expect(await cron()).toEqual([offerId(longest), offerId(recent)]);
  });

  it('a failed look at what this run sent holds the newer payment for a run', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    m.failRead = (table, kind, where) => table === 'transaction_followups' && kind === 'select' && where.includes(' state::text') && where.startsWith('id::text');
    expect(await cron()).toEqual([offerId(first)]);
    m.failRead = null;
    expect(await cron()).toEqual([offerId(second)]);
  });

  it('a payment paid earlier but confirmed later does not jump ahead of the newer one', async () => {
    const newer = await paid({ paidAgo: HOUR });
    const late = await paid({ paidAgo: 3 * HOUR, enrolledAgo: 0 });
    expect(await cron()).toEqual([offerId(newer)]);
    expect(await cron()).toEqual([]);
    expect([await state(newer), await state(late)]).toEqual(['card_active', 'waiting_card']);
  });

  it('a suspended customer in the run gets nothing and both are retired (#1103)', async () => {
    const first = await refusedOffer();
    const second = await paid({ paidAgo: HOUR });
    await q(`INSERT INTO customer_suspensions (phone, suspended_by, reason) VALUES ($1,$2,'abuse report')`, [phone.slice(1), customer]);
    expect(await cron()).toEqual([]);
    expect([await state(first), await state(second), (await offer(first)).state]).toEqual(['done', 'done', 'pending']);
  });

  it.each(['before the run acts', 'at the newer payment'])('card offers unreadable %s: held for that run only, and logged', async when => {
    const first = await ignoredOffer();
    const second = await paid({ paidAgo: HOUR });
    // The run's own reads are the two that list several payments; the resume path's reads name one.
    let reads = 0;
    m.failRead = (table, kind, where) => table === 'payment_saved_card_offers' && kind === 'select' && where.startsWith('payment_id::text')
      && ++reads === (when === 'before the run acts' ? 1 : 2);
    vi.mocked(logger.warn).mockClear();
    expect(await cron()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[TRANSACTION-FOLLOWUP] Recovery'), expect.anything());
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['card_active', 'sent', 'waiting_card']);
    m.failRead = null;
    expect(await cron()).toEqual([offerId(second)]);
    expect(await state(first)).toBe('done');
  });
});

describe('the run holds only for a prompt it saw go out: an owner that cannot move never freezes the chat', () => {
  /** The older row owns the chat, sent nothing in this run and never will; the newer one was queued during a PIN step. */
  const abandoned = (id: string) => setOffer(id, `state = 'accepted', resolved_at = now() - interval '1 hour'`);
  const refund = (id: string) => q(`UPDATE payments SET status = 'refunded' WHERE id = $1`, [id]);
  const owners: Record<string, () => Promise<string>> = {
    'accepted, abandoned and refunded': async () => { const id = await ignoredOffer(); await abandoned(id); await refund(id); return id; },
    'a Connect payment left on its card step with no offer, refunded': async () => {
      const id = await paid({ paidAgo: 2 * HOUR, connect: true, card: false });
      await setState(id, 'card_active'); await refund(id); return id;
    },
    'offer declined, follow-up still on the card step, refunded': async () => {
      const id = await ignoredOffer();
      await setOffer(id, `state = 'declined', resolved_at = now()`); await refund(id); return id;
    },
    'accepted and abandoned, its confirmation delivery failed': async () => {
      const id = await ignoredOffer(); await abandoned(id);
      await q(`UPDATE payment_confirmation_deliveries SET delivery_status = 'failed' WHERE payment_id = $1`, [id]); return id;
    },
  };
  it.each(Object.keys(owners))('%s: the newer payment gets its offer in the first run', async kind => {
    const owner = await owners[kind]();
    const before = await offer(owner);
    const second = await paid({ paidAgo: HOUR });
    expect(await cron()).toEqual([offerId(second)]);
    expect([await state(owner), await state(second)]).toEqual(['done', 'card_active']);
    expect(await offer(owner)).toEqual(before);
  });

  it('accepted, abandoned and refunded: a newer free booking gets its menu in the first run', async () => {
    const owner = await owners['accepted, abandoned and refunded']();
    await pinSession(shop);
    expect(await free()).toBe('ready');
    await endPin();
    await cron();
    expect([await state(owner), menus().length]).toEqual(['done', 1]);
  });
});

describe('menu-only transactions keep their place: nothing waits behind a newer prompt that it would have preceded', () => {
  it('a free booking, then a card payment, both queued: menu and offer in one run', async () => {
    await pinSession(shop);
    const key = randomUUID();
    expect(await free(key)).toBe('ready');
    await q('UPDATE transaction_followups SET created_at = $2, updated_at = $2 WHERE completion_key = $1', [key, ago(2 * HOUR)]);
    const second = await paid({ paidAgo: HOUR });
    await endPin();
    const sent = await cron();
    expect([menus().length, sent[1], sent.length]).toEqual([1, offerId(second), 2]);
    expect((await q('SELECT state FROM transaction_followups WHERE completion_key = $1', [key]))[0].state).toBe('done');
  });

  it('an owner owing its menu, a queued Connect payment and a card payment: two menus, then the offer', async () => {
    const owner = await older('menu_ready');
    const connect = await paid({ paidAgo: HOUR, connect: true, card: false });
    const card = await paid({ paidAgo: MIN });
    const sent = await cron();
    expect([menus().length, sent[2], sent.length]).toEqual([2, offerId(card), 3]);
    expect([await state(owner), await state(connect), await state(card)]).toEqual(['done', 'done', 'card_active']);
  });

  it('two menu-only payments and the newest menu may not have arrived: the older one has had its menu', async () => {
    const first = await paid({ paidAgo: 2 * HOUR, card: false });
    const second = await paid({ paidAgo: HOUR, card: false, shop: shop2 });
    m.onSend = async msg => { if (msg.buttons?.some(b => b.id.includes(shop2))) throw new AmbiguousSendError('timeout', 'attempt'); };
    await cron();
    expect([await state(first), await state(second)]).toEqual(['done', 'menu_sending']);
    expect(menus()).toHaveLength(1);
  });

  it('three menu-only payments arrive oldest first, as before', async () => {
    for (const [hours, at] of [[3, shop], [2, shop2], [1, shop]] as const) await paid({ paidAgo: hours * HOUR, card: false, shop: at });
    const sent = await cron();
    expect(menus()).toHaveLength(3);
    expect(m.sent.map(s => s.ids.find(i => i.startsWith('menu:')))).toEqual([`menu:${shop}`, `menu:${shop2}`, `menu:${shop}`]);
    expect(sent).toHaveLength(3);
  });
});

describe('a refunded newest payment does not hold the one before it', () => {
  it.each(['payment time', 'recovery run'])('a refunded newest payment, at %s', async when => {
    const first = await ignoredOffer({ paidAgo: 5 * HOUR });
    const middle = await paid({ paidAgo: 3 * HOUR });
    const refunded = await paid({ paidAgo: HOUR });
    await q(`UPDATE payments SET status = 'refunded' WHERE id = $1`, [refunded]);
    if (when === 'recovery run') await cron(); else await resume(middle);
    expect([await state(first), await state(middle), await state(refunded)]).toEqual(['done', 'card_active', 'waiting_card']);
    expect([offersFor(middle), offersFor(refunded)]).toEqual([1, 0]);
  });

  it('a newest payment refunded while queued in a free chat does not stop the older one', async () => {
    const older = await paid({ paidAgo: 3 * HOUR });
    const refunded = await paid({ paidAgo: HOUR });
    await q(`UPDATE payments SET status = 'refunded' WHERE id = $1`, [refunded]);
    expect(await cron()).toEqual([offerId(older)]);
  });
});

describe('takeover reads: scope, ties and failures', () => {
  it('a newer transaction waiting on another number, or for another customer, does not hold this one back', async () => {
    const first = await ignoredOffer({ paidAgo: 5 * HOUR });
    const middle = await paid({ paidAgo: 3 * HOUR });
    await paid({ paidAgo: HOUR, channel: otherChannel });
    const other = await paid({ paidAgo: HOUR });
    await q(`UPDATE transaction_followups SET phone = '+2348000000099' WHERE payment_id = $1`, [other]);
    await resume(middle);
    expect([await state(first), await state(middle)]).toEqual(['done', 'card_active']);
  });

  it('a newer free transaction that is ready holds a middle payment back', async () => {
    const first = await ignoredOffer({ paidAgo: 5 * HOUR });
    const middle = await paid({ paidAgo: 3 * HOUR });
    await q(`INSERT INTO transaction_followups (completion_key, business_id, phone, channel_id, kind, state) VALUES ($1,$2,$3,$4,'ticketing','ready')`,
      [randomUUID(), shop, phone, shared]);
    await resume(middle);
    expect([await state(first), await state(middle), m.sent.length]).toEqual(['card_active', 'waiting_card', 0]);
  });

  it('a transaction paid at the same instant is not newer', async () => {
    const first = await ignoredOffer();
    const second = await paid({ paidAgo: 2 * HOUR });
    await q('UPDATE payments SET paid_at = (SELECT paid_at FROM payments WHERE id = $1) WHERE id = $2', [first, second]);
    await resume(second);
    expect([await state(first), (await offer(first)).state, await state(second)]).toEqual(['card_active', 'sent', 'waiting_card']);
  });

  it('an older free transaction does not become the newer one because the cron touched it', async () => {
    const owner = await ignoredOffer({ paidAgo: HOUR });
    await q(`INSERT INTO transaction_followups (completion_key, business_id, phone, channel_id, kind, state, created_at) VALUES ($1,$2,$3,$4,'ticketing','ready',$5)`,
      [randomUUID(), shop, phone, shared, ago(3 * HOUR)]);
    expect(await cron()).toEqual([]);
    expect(await cron()).toEqual([]);
    expect([await state(owner), (await offer(owner)).state]).toEqual(['card_active', 'sent']);
  });

  it('a send started 100 seconds ago is still in progress', async () => {
    const first = await older('optin_sending', ago(100_000));
    const second = await paid();
    await resume(second);
    expect([await state(first), await state(second), m.sent.length]).toEqual(['optin_sending', 'waiting_card', 0]);
  });

  it.each(['transaction_followups', 'payments'])('a failed %s read during the takeover keeps the older prompt, does not throw, and is retried', async table => {
    const first = await ignoredOffer();
    const second = await paid({ card: true });
    // The takeover's reads are the first ones after the PIN check that follows the refused claim.
    let pinReads = 0;
    m.failRead = (read, kind) => {
      if (read === 'bot_sessions') pinReads++;
      return pinReads >= 2 && read === table && kind === 'select';
    };
    await resume(second);
    expect([await state(first), (await offer(first)).state, await state(second), m.sent.length]).toEqual(['card_active', 'sent', 'waiting_card', 0]);
    m.failRead = null;
    await cron();
    expect([await state(first), await state(second)]).toEqual(['done', 'card_active']);
  });

  it('an offer the customer accepts between the read and the decline keeps the chat', async () => {
    const first = await ignoredOffer();
    const second = await paid();
    m.onRpc = async name => { if (name === 'decline_saved_card_offer') await setOffer(first, `state = 'accepted', resolved_at = now()`); };
    await resume(second);
    expect([await state(first), (await offer(first)).state, await state(second), m.sent.length]).toEqual(['card_active', 'accepted', 'waiting_card', 0]);
  });
});
