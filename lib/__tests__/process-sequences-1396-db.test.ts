/**
 * #1396 — the sequence cron, the STOP check and the free-reply category on real PostgreSQL.
 *
 * Runs the real route (app/api/cron/process-sequences), the real sequence service, the real Rules
 * sender, the real opt-out reader, the real ChannelResolver and the real suspension check against a
 * fully migrated disposable database (scripts/ci-bootstrap-test-db.sh), as service_role, through the
 * PostgREST-shaped client in helpers/pg-supabase.ts. Mocked: the Meta sender (records which channel
 * sent what; one case runs the real sender and fakes only the Meta HTTP call), the key decryptor,
 * the 24-hour window lookup (its own tests cover it), the conversation limit and the logger.
 *
 *   AT8   two cron runs at once on one due step: the conditional claim lets exactly one send it.
 *   AT13b one customer enrolled in both phone forms: the earliest row is kept, the other cancelled, one send.
 *   AT12  the sequence-ownership filter: a row whose sequence is another shop's is cancelled, nothing sent,
 *         and enrollInSequence refuses another shop's sequence.
 *   AT16  ruleOptOutState on the real messaging_opt_outs table, and a STOP row cancelling an enrollment.
 *   AT13  enrollInSequence stores digits only and sees an existing "+" row.
 *   AT1   with the real sender: the attempt row is message_category 'service' on the shop's own channel.
 *   AT20  a 'service' attempt with no billing purpose is authorised through M598 as an included reply.
 *
 * messaging_opt_outs (M237) has no migration grant: on Supabase the server role's rights on it come
 * from the platform's default privileges, which this replay does not model (docs/RELEASE_V3_GATE.md,
 * "Sixth case"). beforeAll grants SELECT to service_role to model that, and one case revokes it to
 * prove the reader fails closed without it.
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/w1396_test npx vitest run lib/__tests__/process-sequences-1396-db.test.ts
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createPgSupabase } from './helpers/pg-supabase';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the #1396 sequence tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) throw new Error('Disposable local PostgreSQL required');

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  db: null as unknown,
  sends: [] as Array<{ channelId: string; to: string; text: string; messageCategory?: string }>,
  /** When set, the real MetaCloudSender runs (attempt row, financial check); only the Meta HTTP call is faked. */
  realSender: false,
  metaCalls: [] as Array<{ to: string; text: string }>,
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class {
  constructor(public opts: unknown) {}
  async sendText(msg: { to: string; text: string }) { h.metaCalls.push(msg); return { messageId: `wamid.real-${h.metaCalls.length}` }; }
} }));
vi.mock('@/lib/channels/channel-key', () => ({
  isOwnNumber: (r: Row) => r.channel_type === 'dedicated' && r.connection_method === 'embedded_signup',
  senderAccessToken: (r: Row) => (r.meta_access_token as string | null) || null,
  channelAccessToken: (r: Row) => (r.meta_access_token as string | null) || null,
}));
vi.mock('@/lib/channels/message-sender', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/channels/message-sender')>();
  class RecordingSender extends actual.MetaCloudSender {
    private readonly chId: string;
    constructor(...args: ConstructorParameters<typeof actual.MetaCloudSender>) { super(...args); this.chId = (args[2] as { id: string }).id; }
    async sendText(msg: { to: string; text: string; messageCategory?: string }) {
      h.sends.push({ channelId: this.chId, to: msg.to, text: msg.text, messageCategory: msg.messageCategory });
      if (h.realSender) return super.sendText({ ...msg, noRetry: true });
      return { success: true, messageId: `wamid-${h.sends.length}` };
    }
  }
  return { ...actual, MetaCloudSender: RecordingSender };
});
vi.mock('@/lib/forms/form-send', () => ({ businessChatWindowState: async () => 'open' }));
vi.mock('@/lib/bot/conversation-guard', () => ({
  checkConversationLimit: async () => ({ allowed: true }),
  trackOutboundMessage: async () => {},
}));

import { GET } from '@/app/api/cron/process-sequences/route';
import { enrollInSequence } from '@/lib/bot/automation/sequence-service';
import { ruleOptOutState } from '@/lib/bot/automation/opt-out-state';

pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
let service: ReturnType<typeof createPgSupabase>;

async function q<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await pool.query(text, values)).rows as T[];
}
/** As service_role, the role the app uses (businesses may only be created by the server). */
async function svc<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN; SET LOCAL ROLE service_role');
    const r = await c.query(text, values);
    await c.query('COMMIT');
    return r.rows as T[];
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}

const OWNER = '00000000-0000-4396-a000-000000000001';
const MIN = 60_000;
/** Millisecond ISO times: the route claims on the exact next_send_at it read, as PostgREST returns it. */
const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const phone = () => `23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
const cron = () => GET(new NextRequest('http://localhost/api/cron/process-sequences', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));

async function shop(kind: 'own' | 'shared'): Promise<{ biz: string; channel: string }> {
  const biz = randomUUID(), channel = randomUUID(), tag = biz.slice(0, 8);
  if (kind === 'shared') {
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token, is_active)
      VALUES ($1, 'NG', 'shared', NULL, 'meta_cloud', $2, $3, 'shared', 'platform', true)`, [channel, `23470${tag}`, `pn-shared-${tag}`]);
  }
  await svc(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, wa_method, assigned_channel_id)
    VALUES ($1, 'm1396', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', $4, $5)`,
  [biz, `m1396-${tag}`, OWNER, kind === 'own' ? 'transfer' : 'shared', kind === 'shared' ? channel : null]);
  if (kind === 'own') {
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token, is_active)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'embedded_signup', 'own-key', true)`, [channel, biz, `23490${tag}`, `pn-own-${tag}`]);
  }
  return { biz, channel };
}

async function sequence(biz: string): Promise<string> {
  const [s] = await q<{ id: string }>(`INSERT INTO bot_sequences (business_id, name, trigger_event, is_active)
    VALUES ($1, 'Follow up', 'after_order', true) RETURNING id`, [biz]);
  await q(`INSERT INTO bot_sequence_steps (sequence_id, step_order, delay_minutes, message_type, message_content)
    VALUES ($1, 1, 0, 'text', 'Hi {customer_name}'), ($1, 2, 60, 'text', 'Step two')`, [s.id]);
  return s.id;
}

async function enroll(seq: string, biz: string, customer: string, over: { createdAt?: string; nextSendAt?: string } = {}): Promise<string> {
  const [e] = await q<{ id: string }>(`INSERT INTO bot_sequence_enrollments
    (sequence_id, business_id, customer_phone, current_step, next_send_at, status, context, created_at)
    VALUES ($1, $2, $3, 0, $4, 'active', '{"customer_name":"Ada"}'::jsonb, $5) RETURNING id`,
  [seq, biz, customer, over.nextSendAt ?? at(-MIN), over.createdAt ?? at(-10 * MIN)]);
  return e.id;
}

async function enrollment(id: string): Promise<Row> {
  const [r] = await q(`SELECT status, current_step, next_send_at, context FROM bot_sequence_enrollments WHERE id = $1`, [id]);
  return r;
}

/** The financial gate on, with M598's decided numbers (a new config version, as the owner role). */
async function gateOn() {
  const snap = {
    messaging_financial_gate: true,
    messaging_pricing: { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { marketing: 800, utility: 300, service: 5, '*': 500 } } } },
    reply_fair_use: { monthly_free_replies_by_tier: { free: 100, growth: 300, business: 600 }, trial_free_replies: 300,
      reply_grace_per_month: 100, payment_step_exempt_daily_cap: 30, soft_until: null, counting_starts_at: null },
  };
  await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by) VALUES ($1::jsonb, clock_timestamp(), $2)`, [JSON.stringify(snap), OWNER]);
}

/** The first `n` reads of `table` wait for each other, so concurrent runs read the same state before any writes. */
function withBarrier(client: ReturnType<typeof createPgSupabase>, table: string, n: number) {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>(res => { open = res; });
  return {
    ...client,
    from: (t: string) => {
      const query = client.from(t);
      if (t !== table) return query;
      const then = query.then.bind(query);
      (query as unknown as Row).then = ((ok: unknown, bad: unknown) => {
        if (++arrived >= n) open();
        return gate.then(() => then(ok as never, bad as never));
      }) as never;
      return query;
    },
  };
}

beforeAll(async () => {
  process.env.CRON_SECRET = 'cron-1396';
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'owner-1396@test.example', '{}') ON CONFLICT (id) DO NOTHING`, [OWNER]);
  await q(`GRANT SELECT ON public.messaging_opt_outs TO service_role`);
  service = createPgSupabase(pool);
}, 60000);
afterAll(async () => { await pool?.end(); });
beforeEach(() => { h.sends = []; h.metaCalls = []; h.realSender = false; h.db = service; });

describe('AT8 at-most-once claim (real conditional update)', () => {
  it('two cron runs that read the same due step: exactly one sends it, from the shop own number, as a free reply', async () => {
    const { biz, channel } = await shop('own');
    const customer = phone();
    const id = await enroll(await sequence(biz), biz, customer);
    // Both runs finish their due scan before either claims: they hold the same next_send_at.
    h.db = withBarrier(service, 'bot_sequences', 2);
    const [a, b] = await Promise.all([cron(), cron()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const tallies = [await a.json(), await b.json()];
    const mine = h.sends.filter(s => s.to === customer);
    expect(mine).toEqual([{ channelId: channel, to: customer, text: 'Hi Ada', messageCategory: 'service' }]);
    expect(tallies.map(t => t.not_claimed ?? 0).reduce((x, y) => x + y)).toBeGreaterThanOrEqual(1);
    const row = await enrollment(id);
    expect(row).toMatchObject({ status: 'active', current_step: 1 });
    expect(row.context).not.toHaveProperty('_sending_step');
    expect(new Date(row.next_send_at as string).getTime()).toBeGreaterThan(Date.now() + 50 * MIN);
  });

  it('AT1 attempt row: the real sender records message_category service on the shop own channel (no shared-number allowance applies)', async () => {
    const { biz, channel } = await shop('own');
    const customer = phone();
    const id = await enroll(await sequence(biz), biz, customer);
    await gateOn();
    h.realSender = true;
    expect((await cron()).status).toBe(200);
    expect(h.metaCalls.filter(c => c.to === customer)).toEqual([{ to: customer, text: 'Hi Ada' }]);
    const attempts = await q(`SELECT message_category, channel_id, billing_purpose FROM message_send_attempts WHERE business_id = $1`, [biz]);
    expect(attempts).toEqual([{ message_category: 'service', channel_id: channel, billing_purpose: null }]);
    expect(await enrollment(id)).toMatchObject({ status: 'active', current_step: 1 });
  });

  it('a shared-number shop sends from its assigned shared number', async () => {
    const { biz, channel } = await shop('shared');
    const customer = phone();
    await enroll(await sequence(biz), biz, customer);
    expect((await cron()).status).toBe(200);
    expect(h.sends.filter(s => s.to === customer)).toEqual([{ channelId: channel, to: customer, text: 'Hi Ada', messageCategory: 'service' }]);
  });
});

describe('AT13b one customer in two phone forms', () => {
  it('keeps the earliest row, cancels the other as a duplicate, sends once', async () => {
    const { biz } = await shop('own');
    const seq = await sequence(biz);
    const customer = phone();
    const older = await enroll(seq, biz, `+${customer}`, { createdAt: at(-20 * MIN) });
    const newer = await enroll(seq, biz, customer, { createdAt: at(-5 * MIN) });
    expect((await cron()).status).toBe(200);
    expect(h.sends.filter(s => s.to.replace(/\D/g, '') === customer)).toHaveLength(1);
    expect(await enrollment(older)).toMatchObject({ status: 'active', current_step: 1 });
    expect(await enrollment(newer)).toMatchObject({ status: 'cancelled', current_step: 0, context: { _cancel_reason: 'duplicate' } });
  });

  it('a cancel is conditional on active: a completed row stays completed', async () => {
    const { biz } = await shop('own');
    const seq = await sequence(biz);
    const customer = phone();
    const done = await enroll(seq, biz, customer);
    await q(`UPDATE bot_sequence_enrollments SET status = 'completed' WHERE id = $1`, [done]);
    const { error } = await service.from('bot_sequence_enrollments')
      .update({ status: 'cancelled', context: { _cancel_reason: 'duplicate' } }).eq('id', done).eq('status', 'active');
    expect(error).toBeNull();
    expect(await enrollment(done)).toMatchObject({ status: 'completed' });
  });
});

describe('AT12 sequence-ownership filter', () => {
  it('a row naming one shop with another shop sequence is cancelled and nothing is sent', async () => {
    const { biz: owner } = await shop('own');
    const { biz: other } = await shop('own');
    const customer = phone();
    const id = await enroll(await sequence(owner), other, customer);
    expect((await cron()).status).toBe(200);
    expect(h.sends.filter(s => s.to === customer)).toEqual([]);
    expect(await enrollment(id)).toMatchObject({ status: 'cancelled', context: { _cancel_reason: 'sequence_not_owned' } });
  });
});

describe('AT16 STOP on the real messaging_opt_outs table', () => {
  async function optOut(customer: string, over: { biz?: string | null; channel?: string; resubscribed?: boolean } = {}) {
    await q(`INSERT INTO messaging_opt_outs (phone, business_id, channel, resubscribed_at) VALUES ($1, $2, $3, $4)`,
      [customer, over.biz ?? null, over.channel ?? 'whatsapp', over.resubscribed ? new Date().toISOString() : null]);
  }

  it('ruleOptOutState: this shop, every shop, either phone form; not after resubscribe, not another shop, not SMS only', async () => {
    const { biz } = await shop('own');
    const { biz: other } = await shop('own');
    const [a, b, c, d, e, f] = [phone(), phone(), phone(), phone(), phone(), phone()];
    await optOut(`+${a}`, { biz });
    await optOut(b);
    await optOut(c, { biz, resubscribed: true });
    await optOut(d, { biz: other });
    await optOut(e, { biz, channel: 'sms' });
    await optOut(f, { biz, channel: 'all' });
    expect(await ruleOptOutState(service as never, a, biz)).toBe('opted_out');
    expect(await ruleOptOutState(service as never, `+${b}`, biz)).toBe('opted_out');
    expect(await ruleOptOutState(service as never, c, biz)).toBe('none');
    expect(await ruleOptOutState(service as never, d, biz)).toBe('none');
    expect(await ruleOptOutState(service as never, e, biz)).toBe('none');
    expect(await ruleOptOutState(service as never, f, biz)).toBe('opted_out');
    expect(await ruleOptOutState(service as never, phone(), biz)).toBe('none');
  });

  it('without the server role read right the reader answers error (fails closed), never none', async () => {
    const { biz } = await shop('own');
    await q(`REVOKE SELECT ON public.messaging_opt_outs FROM service_role`);
    try {
      expect(await ruleOptOutState(service as never, phone(), biz)).toBe('error');
    } finally {
      await q(`GRANT SELECT ON public.messaging_opt_outs TO service_role`);
    }
  });

  it('a customer who sent STOP: the enrollment is cancelled as opted_out and nothing is sent', async () => {
    const { biz } = await shop('own');
    const customer = phone();
    await optOut(`+${customer}`, { biz });
    const id = await enroll(await sequence(biz), biz, customer);
    expect((await cron()).status).toBe(200);
    expect(h.sends.filter(s => s.to === customer)).toEqual([]);
    const row = await enrollment(id);
    expect(row).toMatchObject({ status: 'cancelled', current_step: 0, context: { _cancel_reason: 'opted_out' } });
    expect(row.context).not.toHaveProperty('_sending_step');
  });
});

describe('AT12/AT13 enrollInSequence on real tables', () => {
  it('stores digits only, is not repeated for a "+" row, and refuses another shop sequence', async () => {
    const { biz } = await shop('own');
    const { biz: other } = await shop('own');
    const seq = await sequence(biz);
    const customer = phone();
    await enrollInSequence(service as never, biz, seq, `+${customer}`, { customer_name: 'Ada' });
    const rows = await q(`SELECT customer_phone, status FROM bot_sequence_enrollments WHERE sequence_id = $1`, [seq]);
    expect(rows).toEqual([{ customer_phone: customer, status: 'active' }]);

    const seq2 = await sequence(biz);
    const plus = phone();
    await enroll(seq2, biz, `+${plus}`, { nextSendAt: at(30 * MIN) });
    await enrollInSequence(service as never, biz, seq2, plus, {});
    expect(await q(`SELECT customer_phone FROM bot_sequence_enrollments WHERE sequence_id = $1`, [seq2])).toEqual([{ customer_phone: `+${plus}` }]);

    await expect(enrollInSequence(service as never, other, seq, phone(), {})).rejects.toThrow('sequence_not_owned');
  });
});

describe('AT20 a service reply with no billing purpose through M598', () => {
  it('is authorised as an included reply at no cost', async () => {
    const { biz, channel } = await shop('shared');
    const [pn] = await q<{ phone_number_id: string }>(`SELECT phone_number_id FROM whatsapp_channels WHERE id = $1`, [channel]);
    await gateOn();
    const c = await pool.connect();
    try {
      await c.query('BEGIN; SET LOCAL ROLE service_role');
      const { rows: [attempt] } = await c.query(`INSERT INTO message_send_attempts
        (business_id, attempt_scope, recipient_phone, recipient_country_code, message_category, phone_number_id, channel_id, billing_purpose, flow_active, units)
        VALUES ($1, 'business', $2, 'NG', 'service', $3, $4, NULL, NULL, 1) RETURNING id`, [biz, `+${phone()}`, pn.phone_number_id, channel]);
      const { rows: [r] } = await c.query(`SELECT public.check_or_authorize_send($1) AS r`, [attempt.id]);
      await c.query('COMMIT');
      expect(r.r).toMatchObject({ authorized: true, reply_allowance: 'included', cost_minor: 0 });
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally { c.release(); }
  });
});
