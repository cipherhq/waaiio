/**
 * #1397: the three marketing Edge Function senders go silent after STOP
 * (Owner decision 2026-12-22: stop marketing only; the nine transactional
 * senders continue). Fails closed: an unreadable opt-out read sends nothing.
 *
 * The semantics under test are ruleOptOutState's (lib/bot/automation/opt-out-state.ts),
 * mirrored for Deno in supabase/functions/_shared/messaging-opt-out.ts: both
 * stored phone forms, channel 'whatsapp' or 'all', no resubscribed_at, and
 * this-shop rows as well as all-shops rows (business_id IS NULL).
 *
 * Each real Edge Function (Deno.serve handler) runs under Node with a stubbed
 * Deno global, an in-memory database in place of supabase-js, and a stubbed
 * fetch that stands in for the Meta Cloud API. The shared send path
 * (_shared/attempt-recording.ts) runs for real, so "no Meta request and no
 * message_send_attempts row" means nothing was emitted for that number.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'path';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

const h = vi.hoisted(() => {
  const env: Record<string, string> = {
    SUPABASE_URL: 'http://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    WHATSAPP_TOKEN: 'test-token', WHATSAPP_PHONE_NUMBER_ID: 'pn-edge', ENVIRONMENT: 'production',
    NEXT_PUBLIC_APP_URL: 'https://app.invalid',
  };
  const state = { db: null as unknown, handler: null as null | ((req: Request) => Promise<Response>) };
  (globalThis as { Deno?: unknown }).Deno = {
    env: { get: (k: string) => env[k] },
    serve: (fn: (req: Request) => Promise<Response>) => { state.handler = fn; },
  };
  return state;
});
vi.mock('https://esm.sh/@supabase/supabase-js@2', () => ({ createClient: () => h.db }));

import { marketingOptOutState } from '../../supabase/functions/_shared/messaging-opt-out';
import { ruleOptOutState } from '../bot/automation/opt-out-state';

const BIZ = '11111111-1111-4111-8111-111111111111';
const OTHER_BIZ = '22222222-2222-4222-8222-222222222222';
/** STOP to this shop, stored as bare digits. */
const OPTED = '2348011111111';
/** STOP to this shop, stored with a leading '+'. */
const OPTED_PLUS = '2348022222222';
/** STOP to every shop (business_id IS NULL). */
const GLOBAL = '2348033333333';
/** No live opt-out: resubscribed, another shop's row, or another channel. */
const RESUBSCRIBED = '2348044444444';
const OTHER_SHOP = '2348055555555';
const OTHER_CHANNEL = '2348066666666';
const CLEAR = '2348099999999';

const NOW = new Date('2026-12-22T15:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The opt-out fixture: one row per phone above, covering every matcher branch. */
const optOutRows = [
  { id: 'oo-1', phone: OPTED, business_id: BIZ, channel: 'whatsapp', opt_out_type: 'all', resubscribed_at: null },
  { id: 'oo-2', phone: `+${OPTED_PLUS}`, business_id: BIZ, channel: 'whatsapp', opt_out_type: 'all', resubscribed_at: null },
  { id: 'oo-3', phone: GLOBAL, business_id: null, channel: 'all', opt_out_type: 'all', resubscribed_at: null },
  { id: 'oo-4', phone: RESUBSCRIBED, business_id: BIZ, channel: 'whatsapp', opt_out_type: 'all', resubscribed_at: ago(DAY) },
  { id: 'oo-5', phone: OTHER_SHOP, business_id: OTHER_BIZ, channel: 'whatsapp', opt_out_type: 'all', resubscribed_at: null },
  { id: 'oo-6', phone: OTHER_CHANNEL, business_id: BIZ, channel: 'sms', opt_out_type: 'all', resubscribed_at: null },
];

const handlers = new Map<string, (req: Request) => Promise<Response>>();
async function handlerFor(fn: string) {
  if (!handlers.has(fn)) {
    h.handler = null;
    await import(resolve(__dirname, `../../supabase/functions/${fn}/index.ts`));
    if (!h.handler) throw new Error(`${fn} did not register a Deno.serve handler`);
    handlers.set(fn, h.handler);
  }
  return handlers.get(fn)!;
}

let metaTo: string[] = [];
function world(tables: Record<string, Record<string, unknown>[]>): MemoryDb {
  const db = createMemoryDb({
    businesses: [
      { id: BIZ, name: 'Lagos Barbers', messaging_suspended: false, metadata: {} },
      { id: OTHER_BIZ, name: 'Abuja Barbers', messaging_suspended: false, metadata: {} },
    ],
    customer_suspensions: [],
    messaging_opt_outs: optOutRows,
    message_send_attempts: [],
    ...tables,
  });
  (db as unknown as { rpc: unknown }).rpc = async (name: string) => (name === 'check_or_authorize_send'
    ? { data: { enforcement_required: false }, error: null }
    : { data: null, error: null });
  h.db = db;
  return db;
}
async function run(fn: string) {
  const res = await (await handlerFor(fn))(new Request('http://edge.invalid'));
  expect(res.status).toBe(200);
}
const attemptsTo = (db: MemoryDb) => db.tables.message_send_attempts.map(r => String(r.recipient_phone).replace(/\D/g, ''));
const row = (db: MemoryDb, table: string, phoneCol: string, phone: string) =>
  db.tables[table].find(r => String(r[phoneCol]).replace(/\D/g, '') === phone)!;

/** Every phone the three senders are driven with, in one fixed order. */
const PHONES = [OPTED, OPTED_PLUS, GLOBAL, RESUBSCRIBED, OTHER_SHOP, OTHER_CHANNEL, CLEAR];
/** Only these may be messaged for business BIZ. */
const ALLOWED = [RESUBSCRIBED, OTHER_SHOP, OTHER_CHANNEL, CLEAR];

beforeEach(() => {
  metaTo = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    metaTo.push(JSON.parse(init.body).to);
    return new Response(JSON.stringify({ messages: [{ id: `wamid.${metaTo.length}` }] }), { status: 200 });
  }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('_shared/messaging-opt-out marketingOptOutState', () => {
  it('matches ruleOptOutState on every branch: both phone forms, channel, resubscribe, this shop and all shops', async () => {
    const db = world({});
    const cases: Array<[string, 'none' | 'opted_out']> = [
      [OPTED, 'opted_out'],            // stored as digits, matched from digits
      [`+${OPTED}`, 'opted_out'],      // stored as digits, matched from '+' form
      [OPTED_PLUS, 'opted_out'],       // stored with '+', matched from digits
      [`+${OPTED_PLUS}`, 'opted_out'], // stored with '+', matched from '+' form
      [GLOBAL, 'opted_out'],           // business_id IS NULL blocks every shop
      [RESUBSCRIBED, 'none'],          // resubscribed_at set
      [OTHER_SHOP, 'none'],            // another shop's opt-out
      [OTHER_CHANNEL, 'none'],         // channel 'sms'
      [CLEAR, 'none'],                 // no row at all
    ];
    for (const [phone, expected] of cases) {
      expect(await marketingOptOutState(db as never, phone, BIZ)).toBe(expected);
      // The Next-alias reference reaches the same verdict on the same rows.
      expect(await ruleOptOutState(db as never, phone, BIZ)).toBe(expected);
    }
  });

  it('treats a missing or unusable phone as not opted out, and an unreadable table as an error', async () => {
    const db = world({});
    expect(await marketingOptOutState(db as never, null, BIZ)).toBe('none');
    expect(await marketingOptOutState(db as never, '', BIZ)).toBe('none');
    expect(await marketingOptOutState(db as never, 'no digits here', BIZ)).toBe('none');
    db.failReads.add('messaging_opt_outs');
    expect(await marketingOptOutState(db as never, CLEAR, BIZ)).toBe('error');
    expect(await ruleOptOutState(db as never, CLEAR, BIZ)).toBe('error');
  });

  it("sees an all-shops opt-out from a shop that has no row of its own", async () => {
    const db = world({});
    expect(await marketingOptOutState(db as never, GLOBAL, OTHER_BIZ)).toBe('opted_out');
    expect(await marketingOptOutState(db as never, OPTED, OTHER_BIZ)).toBe('none');
  });
});

describe('birthday-campaign', () => {
  const profiles = (phones: string[]) => phones.map(phone => ({
    id: `cp-${phone}`, phone, name: 'Ada', business_id: BIZ, total_visits: 3, birthday_wished_year: null,
    date_of_birth: '1990-12-22T12:00:00Z', notification_opt_in: true,
    businesses: { name: 'Lagos Barbers', category: 'barber', metadata: {} },
  }));

  it('skips every opted-out number, this shop and all shops, and still wishes the rest', async () => {
    const db = world({ customer_profiles: profiles(PHONES) });
    await run('birthday-campaign');
    expect(metaTo).toEqual(ALLOWED);
    expect(attemptsTo(db)).toEqual(ALLOWED);
    for (const phone of [OPTED, OPTED_PLUS, GLOBAL]) {
      expect(row(db, 'customer_profiles', 'phone', phone).birthday_wished_year).toBeNull();
    }
    expect(row(db, 'customer_profiles', 'phone', CLEAR).birthday_wished_year).toBe(2026);
  });

  it('sends nothing when the opt-out table cannot be read (fails closed)', async () => {
    const db = world({ customer_profiles: profiles([CLEAR]) });
    db.failReads.add('messaging_opt_outs');
    await run('birthday-campaign');
    expect(metaTo).toEqual([]);
    expect(db.tables.message_send_attempts).toEqual([]);
    expect(row(db, 'customer_profiles', 'phone', CLEAR).birthday_wished_year).toBeNull();
  });
});

describe('customer-reengagement', () => {
  const profiles = (phones: string[]) => phones.map(phone => ({
    id: `cp-${phone}`, phone, name: 'Ada', business_id: BIZ, total_visits: 3, total_spent: 0,
    last_seen_at: ago(20 * DAY), reengagement_sent_at: null, notification_opt_in: true,
    businesses: { name: 'Lagos Barbers', category: 'barber', country_code: 'NG' },
  }));

  it('skips every opted-out number, this shop and all shops, and still messages the rest', async () => {
    const db = world({ customer_profiles: profiles(PHONES) });
    await run('customer-reengagement');
    expect(metaTo).toEqual(ALLOWED);
    expect(attemptsTo(db)).toEqual(ALLOWED);
    for (const phone of [OPTED, OPTED_PLUS, GLOBAL]) {
      expect(row(db, 'customer_profiles', 'phone', phone).reengagement_sent_at).toBeNull();
    }
    expect(row(db, 'customer_profiles', 'phone', CLEAR).reengagement_sent_at).not.toBeNull();
  });

  it('sends nothing when the opt-out table cannot be read (fails closed)', async () => {
    const db = world({ customer_profiles: profiles([CLEAR]) });
    db.failReads.add('messaging_opt_outs');
    await run('customer-reengagement');
    expect(metaTo).toEqual([]);
    expect(db.tables.message_send_attempts).toEqual([]);
    expect(row(db, 'customer_profiles', 'phone', CLEAR).reengagement_sent_at).toBeNull();
  });
});

describe('abandoned-cart-reminder', () => {
  const sessions = (phones: string[]) => phones.map(phone => ({
    id: `s-${phone}`, whatsapp_number: phone, business_id: BIZ, is_active: true, cart_reminder_sent: false,
    updated_at: ago(2 * HOUR), current_step: 'view_cart', session_data: { cart: [{ id: 'p1' }] },
  }));

  it('skips every opted-out number, this shop and all shops, and still reminds the rest', async () => {
    const db = world({ bot_sessions: sessions(PHONES) });
    await run('abandoned-cart-reminder');
    expect(metaTo).toEqual(ALLOWED);
    expect(attemptsTo(db)).toEqual(ALLOWED);
    for (const phone of [OPTED, OPTED_PLUS, GLOBAL]) {
      expect(row(db, 'bot_sessions', 'whatsapp_number', phone).cart_reminder_sent).toBe(false);
    }
    expect(row(db, 'bot_sessions', 'whatsapp_number', CLEAR).cart_reminder_sent).toBe(true);
  });

  it('sends nothing when the opt-out table cannot be read (fails closed)', async () => {
    const db = world({ bot_sessions: sessions([CLEAR]) });
    db.failReads.add('messaging_opt_outs');
    await run('abandoned-cart-reminder');
    expect(metaTo).toEqual([]);
    expect(db.tables.message_send_attempts).toEqual([]);
    expect(row(db, 'bot_sessions', 'whatsapp_number', CLEAR).cart_reminder_sent).toBe(false);
  });
});
