/**
 * Own number S6a on a real PostgreSQL 17 with every migration applied: the receipt window of a left own
 * number (M593) through the real channel resolver, the real sender with the real M564 billing check
 * (gate ON), and the real one-time alert to the shop owner and Waaiio (Card B words, Owner 2026-12-08).
 * Meta is stubbed at fetch, email at sendEmail; the app's client runs each call as service_role.
 * FAILS, never skips, without its database. It must not share the database with another suite.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S6a receipt-window tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { service: null as unknown, mails: [] as { to: string; subject: string; html: string }[], mailOk: (_to: string): boolean => true };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: () => {}, recordFailure: () => {}, CircuitBreakerOpenError: class extends Error {} }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (mail: { to: string; subject: string; html: string }) => {
    m.mails.push(mail);
    return m.mailOk(mail.to) ? { success: true, id: `em-${randomUUID()}` } : { success: false, error: 'refused' };
  },
}));

// logAdminAudit's own insert, on the real database. (Its dynamic import of the service client races inside
// vitest's mocker when three alerts are recorded at once; the insert itself is unchanged.)
vi.mock('@/lib/admin-audit', () => ({
  logAdminAudit: async (e: { actorId: string | null; action: string; entityType?: string; entityId?: string; details?: unknown }) => {
    const { error } = await (m.service as { from: (t: string) => { insert: (r: unknown) => Promise<{ error: { message: string } | null }> } })
      .from('admin_audit_logs').insert({ actor_id: e.actorId, action: e.action, entity_type: e.entityType ?? null,
        entity_id: e.entityId ?? null, details: e.details ?? null, ip_address: null });
    return error ? { error: error.message } : {};
  },
}));

const PLATFORM_KEY = 'EAAplatform';
vi.stubEnv('META_CLOUD_ACCESS_TOKEN', PLATFORM_KEY);

import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { leftNumberWindow, receiptNotSentText, tellReceiptNotSent } from '@/lib/channels/own-number-receipt';
import { encryptToken } from '@/lib/encryption';
import { esc } from '@/lib/email/templates';

const pool = new pg.Pool({ connectionString: URL_DB, max: 20, options: '-c timezone=UTC' });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const db = createPgSupabase(pool) as Row;
// auth.admin.getUserById as Supabase answers it, read from auth.users.
db.auth = { admin: { getUserById: async (id: string) => {
  const [u] = await q('SELECT id, email FROM auth.users WHERE id = $1', [id]);
  return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'User not found' } };
} } };
m.service = db;

let serial = 0;
const digits = () => `23482${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 13);
const metaId = () => String(Math.floor(1e14 + Math.random() * 9e14));
const insert = async (table: string, row: Row) =>
  (await q(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, Object.values(row)))[0];

async function makeShop(email?: string) {
  const id = randomUUID(), owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email ?? `${owner}@test.example`]);
  await insert('businesses', { id, name: 'S6a shop', slug: `s6a-${id}`, bot_code: `S6${id.slice(0, 8).toUpperCase()}`, owner_id: owner, country_code: 'NG',
    address: '1 Test', city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'transfer' });
  await q(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
    VALUES ($1, 'purchased', 1000000, 'NGN', 1000000, $2)`, [id, `s6a-${id}`]);
  return { id, owner };
}
const makeChannel = (over: Row = {}) => insert('whatsapp_channels', { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: digits(),
  phone_number_id: metaId(), waba_id: metaId(), connection_method: 'embedded_signup', connection_status: 'active', is_active: true,
  meta_access_token: encryptToken(`EAAown${serial++}`), ...over });
/** A shop that left its own number: the row is switched off and has a retirement record (as S7 will write it). */
async function leftShop(record: Row = {}, channelOver: Row = {}) {
  const shop = await makeShop();
  const channel = await makeChannel({ business_id: shop.id, is_active: false, ...channelOver });
  await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id${Object.keys(record).map(k => `, ${k}`).join('')})
    VALUES ($1, $2, 'own_number_leave', $3, $4${Object.keys(record).map((_, i) => `, $${i + 5}`).join('')})`,
    [channel.id, shop.id, channel.phone_number, channel.phone_number_id, ...Object.values(record)]);
  return { shop: shop.id, owner: shop.owner, channel };
}
const attempts = (shop: string) => q('SELECT channel_id, phone_number_id, payer FROM message_send_attempts WHERE business_id = $1', [shop]);
const health = (channel: string) => q('SELECT status FROM own_number_health WHERE channel_id = $1', [channel]);

// ── Meta, stubbed at fetch ──
type Call = { path: string; auth: string; to: string };
let calls: Call[] = [];
let sendReply: () => Response = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }], contacts: [] });
const sends = () => calls.filter(c => c.path.endsWith('/messages'));

beforeAll(async () => {
  await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), NULL)`, [JSON.stringify({ messaging_financial_gate: true,
    messaging_pricing: { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { marketing: 800, utility: 300, service: 0, '*': 500, sms_cost: 698 } } } } })]);
});
afterAll(() => pool.end());
beforeEach(() => {
  calls = []; m.mails = []; m.mailOk = () => true;
  sendReply = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }], contacts: [] });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ path: u.pathname, auth: String((init?.headers as Row)?.Authorization ?? ''), to: body.to });
    return u.pathname.endsWith('/messages') ? sendReply() : Response.json({});
  });
});

const resolve = (channel: string, shop: string, allowRetired?: boolean) =>
  new ChannelResolver(db as never).resolveByChannelIdForBusiness(channel, shop, allowRetired === undefined ? undefined : { allowRetired });

describe('S6a resolver: the left number only by opt-in, only while the database says open', () => {
  it('without the option a left number resolves to nothing (today\'s behaviour)', async () => {
    const { shop, channel } = await leftShop();
    expect(await resolve(channel.id, shop)).toBeNull();
    expect(await resolve(channel.id, shop, false)).toBeNull();
  });

  it('with the option, inside the window: the receipt goes out on the left number, its own phone id and key; M564 payer merchant', async () => {
    const { shop, channel } = await leftShop();
    const r = await resolve(channel.id, shop, true);
    expect(r?.retiredPass).toBe(true);
    expect(r?.channel.id).toBe(channel.id);
    await r!.sender.sendText({ to: '2348011112222', text: 'Payment received' });
    expect(sends()).toHaveLength(1);
    expect(sends()[0].path).toContain(`/${channel.phone_number_id}/messages`);
    expect(sends()[0].auth).toMatch(/^Bearer EAAown\d+$/);
    expect(await attempts(shop)).toEqual([{ channel_id: channel.id, phone_number_id: channel.phone_number_id, payer: 'merchant' }]);
  });

  it('a live own number with the option: the normal path, no pass', async () => {
    const shop = await makeShop();
    const channel = await makeChannel({ business_id: shop.id });
    const r = await resolve(channel.id, shop.id, true);
    expect(r?.channel.id).toBe(channel.id);
    expect(r?.retiredPass).toBeUndefined();
  });

  it.each([
    ['window ended', { usable_until: new Date(Date.now() - 1000).toISOString() }, {}],
    ['key erased', { key_erased_at: new Date().toISOString() }, {}],
    ['key gone from the row', {}, { meta_access_token: null }],
    ['key that cannot be read', {}, { meta_access_token: 'aa:bb:cc' }],
  ] as [string, Row, Row][])('%s: nothing resolves, nothing is sent', async (_n, record, over) => {
    const { shop, channel } = await leftShop(record, over);
    expect(await resolve(channel.id, shop, true)).toBeNull();
    expect(sends()).toHaveLength(0);
  });

  it('an inactive row never left (no retirement record), and another shop asking: nothing', async () => {
    const shop = await makeShop();
    const off = await makeChannel({ business_id: shop.id, is_active: false });
    expect(await resolve(off.id, shop.id, true)).toBeNull();
    const { channel } = await leftShop();
    expect(await resolve(channel.id, (await makeShop()).id, true)).toBeNull();
  });

  it('window ends or key is erased after the number was chosen: refused at the send, zero Meta calls', async () => {
    for (const change of ['usable_until = now() - interval \'1 second\'', 'key_erased_at = now()']) {
      const { shop, channel } = await leftShop();
      const r = await resolve(channel.id, shop, true);
      expect(r?.retiredPass).toBe(true);
      await q(`UPDATE own_number_retirements SET ${change} WHERE channel_id = $1`, [channel.id]);
      await expect(r!.sender.sendText({ to: '2348011112222', text: 'Payment received' })).rejects.toThrow(/receipt window is not usable/);
    }
    expect(sends()).toHaveLength(0);
  });

  it('Meta refuses on the left number: no health judgement is written for it', async () => {
    const { shop, channel } = await leftShop();
    sendReply = () => Response.json({ error: { message: 'x', code: 190 } }, { status: 401 });
    const r = await resolve(channel.id, shop, true);
    await expect(r!.sender.sendText({ to: '2348011112222', text: 'Payment received', noRetry: true })).rejects.toThrow();
    expect(sends()).toHaveLength(1);
    expect(await health(channel.id)).toEqual([]);
  });

  it('leftNumberWindow gives the database\'s answer', async () => {
    const open = await leftShop();
    const closed = await leftShop({ key_erased_at: new Date().toISOString() });
    const shop = await makeShop();
    const never = await makeChannel({ business_id: shop.id, is_active: false });
    expect(await leftNumberWindow(db as never, open.channel.id, open.shop)).toBe('open');
    expect(await leftNumberWindow(db as never, closed.channel.id, closed.shop)).toBe('closed');
    expect(await leftNumberWindow(db as never, never.id, shop.id)).toBe('none');
    expect(await leftNumberWindow(db as never, undefined, shop.id)).toBe('none');
  });
});

describe('S6a alert: shop owner and Waaiio told once per payment (Card B words)', () => {
  const ref = (shop: string) => ({ paymentId: randomUUID(), businessId: shop, customer: 'Ada', amount: '₦5,000', reference: 'WA-PAY-1' });
  const audits = (paymentId: string) => q(`SELECT details->>'notice' AS notice FROM admin_audit_logs WHERE action = 'own_number_receipt_alert_sent' AND entity_id = $1 ORDER BY 1`, [paymentId]);
  async function proveNotice(owner: string, email: string) {
    const proof = randomUUID();
    await q(`INSERT INTO own_number_notice_proofs (proof_id, owner_id, method) VALUES ($1, $2, 'code')`, [proof, owner]);
    await q('INSERT INTO own_number_notice_addresses (owner_id, email, proof_id) VALUES ($1, $2, $3)', [owner, email, proof]);
  }

  it('the words', () => {
    expect(receiptNotSentText({ customer: 'Ada', amount: '₦5,000', reference: 'WA-PAY-1' })).toBe(
      'We couldn\'t send Ada\'s receipt for ₦5,000 (WA-PAY-1) on WhatsApp because your old number was left. Please contact them.');
  });

  it('notice address, account email and Waaiio each get it once; a second run sends nothing', async () => {
    const { shop, owner } = await leftShop();
    await proveNotice(owner, `notice-${owner}@test.example`);
    const r = ref(shop);
    expect(await tellReceiptNotSent(db as never, r)).toBe('told');
    expect(m.mails.map(x => x.to).sort()).toEqual([`${owner}@test.example`, `notice-${owner}@test.example`, 'support@waaiio.com'].sort());
    expect(m.mails.every(x => x.html.includes(esc(receiptNotSentText(r))))).toBe(true);
    expect((await audits(r.paymentId)).map(a => a.notice).filter(n => n === 'waaiio')).toEqual(['waaiio']);
    expect(await audits(r.paymentId)).toHaveLength(3);
    // No email address is stored in the audit.
    expect(JSON.stringify(await q('SELECT details FROM admin_audit_logs WHERE entity_id = $1', [r.paymentId]))).not.toContain('@');
    m.mails = [];
    expect(await tellReceiptNotSent(db as never, r)).toBe('told');
    expect(m.mails).toEqual([]);
  });

  it('a phone-only placeholder account email is not used', async () => {
    const shop = await makeShop(`${randomUUID()}@phone.waaiio.com`);
    const channel = await makeChannel({ business_id: shop.id, is_active: false });
    await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id) VALUES ($1, $2, 'own_number_leave', $3, $4)`,
      [channel.id, shop.id, channel.phone_number, channel.phone_number_id]);
    await proveNotice(shop.owner, `notice-${shop.owner}@test.example`);
    expect(await tellReceiptNotSent(db as never, ref(shop.id))).toBe('told');
    expect(m.mails.map(x => x.to).sort()).toEqual([`notice-${shop.owner}@test.example`, 'support@waaiio.com'].sort());
  });

  it('one email fails: retry sends only the missing one; three tries used up: gave up, nothing sent', async () => {
    const { shop, owner } = await leftShop();
    const r = ref(shop);
    m.mailOk = to => to !== 'support@waaiio.com';
    expect(await tellReceiptNotSent(db as never, r)).toBe('retry');
    expect(m.mails.map(x => x.to).sort()).toEqual([`${owner}@test.example`, 'support@waaiio.com'].sort());
    m.mails = [];
    expect(await tellReceiptNotSent(db as never, r)).toBe('retry');
    expect(m.mails.map(x => x.to)).toEqual(['support@waaiio.com']);
    m.mails = [];
    expect(await tellReceiptNotSent(db as never, r)).toBe('retry');
    m.mails = [];
    expect(await tellReceiptNotSent(db as never, r)).toBe('gave_up');
    expect(m.mails).toEqual([]);
  });
});
