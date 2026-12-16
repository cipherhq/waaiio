/**
 * #1396: sequence steps are sent by the app cron (app/api/cron/process-sequences)
 * from the shop's own number when it has one, never to a number that sent STOP,
 * only inside the 24-hour window, as a free service reply, and at most once.
 *
 * Runs the real route, the real sequence service, the real Rules sender
 * (proactiveRuleSender), the real opt-out reader, the real ChannelResolver and the
 * real customer-suspension check against an in-memory database. Mocked: the
 * Meta sender (records which channel sent what), the key decryptor, the 24-hour
 * window lookup (set per number here; its own tests cover it), the conversation
 * limit and the logger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { resolve } from 'path';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  db: null as unknown,
  sends: [] as Array<{ channelId: string; to: string; text: string; messageCategory?: string }>,
  /** Per-number 24-hour window state; default open. */
  window: {} as Record<string, 'open' | 'closed' | 'error'>,
  windowChannels: [] as string[],
  /**
   * Per-number send failure: 'ambiguous' (may have reached Meta), 'wamid' (Meta accepted it, saving its id failed),
   * 'transport' (a timeout the sender could not wrap: no attempt row) or 'fail' (definitely not sent).
   */
  sendFails: {} as Record<string, 'ambiguous' | 'wamid' | 'transport' | 'fail'>,
  limitOk: true,
  /** When set, enrollment updates that advance or settle a row fail (the claim still works). */
  failAdvance: false,
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class { constructor(public opts: unknown) {} } }));
vi.mock('@/lib/channels/channel-key', () => ({
  isOwnNumber: (r: Row) => r.channel_type === 'dedicated' && r.connection_method === 'embedded_signup',
  senderAccessToken: (r: Row) => (r.meta_access_token as string | null) || null,
  channelAccessToken: (r: Row) => (r.meta_access_token as string | null) || null,
}));
vi.mock('@/lib/channels/message-sender', () => ({
  MetaCloudSender: class {
    constructor(_cloud: unknown, _db: unknown, private ch: { id: string }) {}
    bindBusiness() {}
    async sendText(msg: { to: string; text: string; messageCategory?: string }) {
      const fail = h.sendFails[msg.to];
      if (fail === 'ambiguous') {
        const { AmbiguousSendError } = await import('@/lib/channels/attempt-recording');
        throw new AmbiguousSendError('timeout after send', 'attempt-1');
      }
      if (fail === 'wamid') {
        const { WamidPersistenceError } = await import('@/lib/channels/attempt-recording');
        throw new WamidPersistenceError('attempt-1', 'wamid.accepted', 'update failed');
      }
      if (fail === 'transport') throw new Error('The operation was aborted due to timeout');
      if (fail === 'fail') throw new Error('Meta 500');
      h.sends.push({ channelId: this.ch.id, ...msg });
      return { success: true, messageId: 'wamid-1' };
    }
  },
}));
vi.mock('@/lib/forms/form-send', () => ({
  businessChatWindowState: async (_db: unknown, _biz: string, channel: { id: string }, to: string) => {
    h.windowChannels.push(channel.id);
    return h.window[to] ?? 'open';
  },
}));
vi.mock('@/lib/bot/conversation-guard', () => ({
  checkConversationLimit: async () => ({ allowed: h.limitOk }),
  trackOutboundMessage: async () => {},
}));

import { GET } from '@/app/api/cron/process-sequences/route';
import { enrollInSequence } from '@/lib/bot/automation/sequence-service';

const OWN_BIZ = '11111111-1111-4111-8111-111111111111';
const SHARED_BIZ = '22222222-2222-4222-8222-222222222222';
const ADA = '2348011112222';
const BOLA = '2348033334444';
const MIN = 60_000;
const past = () => new Date(Date.now() - MIN).toISOString();

let db: MemoryDb;
const enrollments = () => db.tables.bot_sequence_enrollments as Row[];
const row = (id: string) => enrollments().find(r => r.id === id)!;

function enrollment(id: string, over: Row = {}): Row {
  return {
    id, sequence_id: 'seq-own', business_id: OWN_BIZ, customer_phone: ADA, current_step: 0,
    next_send_at: past(), status: 'active', context: { customer_name: 'Ada' }, created_at: '2026-12-01T00:00:00.000Z', ...over,
  };
}

function seed(enrolls: Row[], extra: Record<string, Row[]> = {}) {
  db = createMemoryDb({
    businesses: [
      { id: OWN_BIZ, country_code: 'NG', assigned_channel_id: null, whatsapp_channel_id: null, wa_method: 'transfer', messaging_suspended: false },
      { id: SHARED_BIZ, country_code: 'NG', assigned_channel_id: 'ch-shared', whatsapp_channel_id: null, wa_method: 'shared', messaging_suspended: false },
    ],
    whatsapp_channels: [
      { id: 'ch-own', business_id: OWN_BIZ, channel_type: 'dedicated', connection_method: 'embedded_signup', meta_access_token: 'own-key', phone_number_id: 'pn-own', provider: 'meta_cloud', is_active: true },
      { id: 'ch-shared', business_id: null, channel_type: 'shared', connection_method: null, meta_access_token: 'platform', phone_number_id: 'pn-shared', provider: 'meta_cloud', is_active: true, country_code: 'NG' },
    ],
    bot_sequences: [
      { id: 'seq-own', business_id: OWN_BIZ, trigger_event: 'after_order', is_active: true },
      { id: 'seq-shared', business_id: SHARED_BIZ, trigger_event: 'after_order', is_active: true },
    ],
    bot_sequence_steps: [
      { id: 'st-1', sequence_id: 'seq-own', step_order: 1, delay_minutes: 0, message_type: 'text', message_content: 'Hi {customer_name}', image_url: null, condition: null },
      { id: 'st-2', sequence_id: 'seq-own', step_order: 2, delay_minutes: 60, message_type: 'text', message_content: 'Step two', image_url: null, condition: null },
      { id: 'st-3', sequence_id: 'seq-shared', step_order: 1, delay_minutes: 0, message_type: 'text', message_content: 'Shared hello', image_url: null, condition: null },
    ],
    bot_sequence_enrollments: enrolls,
    messaging_opt_outs: [],
    customer_suspensions: [],
    ...extra,
  });
  if (h.failAdvance) wrapAdvanceFailure();
  h.db = db;
}

/** Enrollment updates other than the claim (which writes next_send_at + the marker only) fail. */
function wrapAdvanceFailure() {
  const from = db.from.bind(db);
  (db as unknown as { from: (t: string) => unknown }).from = (table: string) => {
    const q = from(table);
    if (table !== 'bot_sequence_enrollments') return q;
    const update = q.update.bind(q);
    q.update = (patch: Row) => {
      const isClaim = '_sending_step' in ((patch.context as Row) || {});
      if (isClaim || !h.failAdvance) return update(patch);
      const failed: Record<string, unknown> = {
        eq: () => failed, select: () => failed,
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'write failed' } }).then(res),
      };
      return failed;
    };
    return q;
  };
}

const cron = (auth = 'Bearer test-cron') => GET(new NextRequest('http://localhost/api/cron/process-sequences', { headers: { authorization: auth } }));
const run = async () => { const res = await cron(); expect(res.status).toBe(200); return res.json(); };

beforeEach(() => {
  process.env.CRON_SECRET = 'test-cron';
  h.sends = []; h.window = {}; h.windowChannels = []; h.sendFails = {}; h.limitOk = true; h.failAdvance = false;
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('AT1/AT2: the step goes out from the right number, as a free service reply', () => {
  it('own-number shop: sent on its own channel with messageCategory service; the row advances', async () => {
    seed([enrollment('e1')]);
    await run();
    expect(h.sends).toEqual([{ channelId: 'ch-own', to: ADA, text: 'Hi Ada', messageCategory: 'service' }]);
    const r = row('e1');
    expect(r.current_step).toBe(1);
    expect(r.status).toBe('active');
    expect(Date.parse(r.next_send_at as string)).toBeGreaterThan(Date.now() + 59 * MIN);
    expect(r.context).toEqual({ customer_name: 'Ada' }); // marker cleared
  });

  it('shared shop: sent on its assigned shared channel, never the own-number channel', async () => {
    seed([enrollment('e2', { sequence_id: 'seq-shared', business_id: SHARED_BIZ })]);
    await run();
    expect(h.sends).toEqual([{ channelId: 'ch-shared', to: ADA, text: 'Shared hello', messageCategory: 'service' }]);
    expect(row('e2').status).toBe('completed');
  });
});

describe('AT3/AT4: STOP', () => {
  it.each([
    ['digits, this shop', { phone: ADA, business_id: OWN_BIZ, channel: 'whatsapp' }],
    ['+digits, this shop', { phone: `+${ADA}`, business_id: OWN_BIZ, channel: 'whatsapp' }],
    ['all shops (NULL), channel all', { phone: `+${ADA}`, business_id: null, channel: 'all' }],
  ])('opted out (%s): nothing sent, enrollment cancelled with the STOP reason', async (_l, optOut) => {
    seed([enrollment('e3')], { messaging_opt_outs: [{ id: 'o1', resubscribed_at: null, ...optOut }] });
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e3').status).toBe('cancelled');
    expect(row('e3').context).toEqual({ customer_name: 'Ada', _cancel_reason: 'opted_out' });
  });

  it('a resubscribed STOP, or a STOP to another shop, does not block', async () => {
    seed([enrollment('e4')], { messaging_opt_outs: [
      { id: 'o1', phone: ADA, business_id: OWN_BIZ, channel: 'whatsapp', resubscribed_at: '2026-12-01T00:00:00Z' },
      { id: 'o2', phone: ADA, business_id: SHARED_BIZ, channel: 'whatsapp', resubscribed_at: null },
    ] });
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Hi Ada']);
  });

  it('a failed opt-out read: nothing sent, nothing advanced, retried after the lease', async () => {
    seed([enrollment('e5')]);
    db.failReads.add('messaging_opt_outs');
    await run();
    expect(h.sends).toEqual([]);
    const r = row('e5');
    expect(r).toMatchObject({ current_step: 0, status: 'active', context: { customer_name: 'Ada' } });
    expect(Date.parse(r.next_send_at as string)).toBeGreaterThan(Date.now() + 9 * MIN);
  });
});

describe('AT5: 24-hour window closed (Owner "Skip it, show it")', () => {
  it('nothing sent; the step is skipped, advanced and recorded', async () => {
    seed([enrollment('e6')]);
    h.window[ADA] = 'closed';
    await run();
    expect(h.sends).toEqual([]);
    const r = row('e6');
    expect(r.current_step).toBe(1);
    const skipped = (r.context as Row)._skipped_steps as Row[];
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ step: 0, reason: 'outside_service_window' });
    expect(typeof skipped[0].at).toBe('string');
  });

  it('an unreadable window state is a retry, not a skip', async () => {
    seed([enrollment('e6b')]);
    h.window[ADA] = 'error';
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e6b')).toMatchObject({ current_step: 0, status: 'active' });
  });
});

describe('AT6: no usable number — never a fallback to the shared number', () => {
  it('own number with no usable key', async () => {
    seed([enrollment('e7')]);
    (db.tables.whatsapp_channels as Row[])[0].meta_access_token = null;
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e7')).toMatchObject({ current_step: 0, status: 'active' });
  });

  it('a transfer shop with no channel at all: nothing sent, never the NG shared number, retried', async () => {
    seed([enrollment('e7t')]);
    db.tables.whatsapp_channels = (db.tables.whatsapp_channels as Row[]).filter(c => c.id !== 'ch-own');
    expect((db.tables.businesses as Row[]).find(b => b.id === OWN_BIZ)).toMatchObject({ wa_method: 'transfer', assigned_channel_id: null });
    await run();
    expect(h.sends).toEqual([]);
    expect(h.windowChannels).toEqual([]);
    expect(row('e7t')).toMatchObject({ current_step: 0, status: 'active', context: { customer_name: 'Ada' } });
  });

  it('a channel read error under strictReads', async () => {
    seed([enrollment('e8')]);
    db.failReads.add('whatsapp_channels');
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e8')).toMatchObject({ current_step: 0, status: 'active', context: { customer_name: 'Ada' } });
  });
});

describe('AT7: a suspended customer (#1103, moved from the edge-function test)', () => {
  it('the suspended customer\'s step is held an hour, unsent; the other advances', async () => {
    seed([enrollment('sus'), enrollment('ok', { customer_phone: BOLA })],
      { customer_suspensions: [{ id: 's1', phone: ADA }] });
    await run();
    expect(h.sends.map(s => s.to)).toEqual([BOLA]);
    const held = row('sus');
    expect(held).toMatchObject({ current_step: 0, status: 'active', context: { customer_name: 'Ada' } });
    expect(Math.abs(Date.parse(held.next_send_at as string) - (Date.now() + 60 * MIN))).toBeLessThan(5_000);
    expect(row('ok').current_step).toBe(1);
  });
});

describe('AT8/AT8b: at most once', () => {
  it('two overlapping runs on one due row send it exactly once', async () => {
    seed([enrollment('e9')]);
    await Promise.all([cron(), cron()]);
    expect(h.sends).toHaveLength(1);
    expect(row('e9').current_step).toBe(1);
  });

  it('a marker left by an earlier run: advanced with no send, recorded as possibly sent', async () => {
    seed([enrollment('e10', { context: { customer_name: 'Ada', _sending_step: 0 } })]);
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e10').current_step).toBe(1);
    expect(((row('e10').context as Row)._skipped_steps as Row[])[0]).toMatchObject({ step: 0, reason: 'possibly_sent' });
  });

  it('an ambiguous send is never resent: the next run sends the next step', async () => {
    seed([enrollment('e11')]);
    h.sendFails[ADA] = 'ambiguous';
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e11').current_step).toBe(1);
    delete h.sendFails[ADA];
    row('e11').next_send_at = past();
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Step two']);
  });

  it.each([
    ['wamid', 'Meta accepted it but saving its id failed (WamidPersistenceError)'],
    ['transport', 'a timeout the sender could not wrap (no attempt row)'],
  ] as const)('%s: %s — advanced as possibly sent, never resent', async (kind, _why) => {
    seed([enrollment(`e11-${kind}`)]);
    h.sendFails[ADA] = kind;
    await run();
    expect(h.sends).toEqual([]);
    expect(row(`e11-${kind}`).current_step).toBe(1);
    expect(((row(`e11-${kind}`).context as Row)._skipped_steps as Row[])[0]).toMatchObject({ step: 0, reason: 'possibly_sent' });
    delete h.sendFails[ADA];
    row(`e11-${kind}`).next_send_at = past();
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Step two']);
  });

  it('a failed advance after a send: the next run advances without resending', async () => {
    h.failAdvance = true;
    seed([enrollment('e12')]);
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Hi Ada']);
    expect(row('e12').current_step).toBe(0);
    expect((row('e12').context as Row)._sending_step).toBe(0);
    h.failAdvance = false;
    row('e12').next_send_at = past();
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Hi Ada']); // not sent again
    expect(row('e12').current_step).toBe(1);
  });

  it('a definite send failure is retried after the lease, with the marker cleared', async () => {
    seed([enrollment('e13')]);
    h.sendFails[ADA] = 'fail';
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e13')).toMatchObject({ current_step: 0, status: 'active', context: { customer_name: 'Ada' } });
  });

  it('the conversation limit refuses: retried, not advanced', async () => {
    seed([enrollment('e14')]);
    h.limitOk = false;
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e14')).toMatchObject({ current_step: 0, status: 'active', context: { customer_name: 'Ada' } });
  });
});

describe('AT9: cron auth', () => {
  it('a wrong secret is refused before any read', async () => {
    seed([enrollment('e15')]);
    const from = vi.spyOn(db, 'from');
    const res = await cron('Bearer wrong');
    expect(res.status).toBe(401);
    expect(from).not.toHaveBeenCalled();
    expect(h.sends).toEqual([]);
  });

  it('no CRON_SECRET on Vercel is refused (500) before any read', async () => {
    seed([enrollment('e16')]);
    delete process.env.CRON_SECRET;
    vi.stubEnv('VERCEL', '1');
    const from = vi.spyOn(db, 'from');
    const res = await cron();
    expect(res.status).toBe(500);
    expect(from).not.toHaveBeenCalled();
  });
});

describe('AT12: sequence-ownership filter', () => {
  it('a row whose sequence belongs to another shop sends nothing and is cancelled', async () => {
    seed([enrollment('e17', { business_id: SHARED_BIZ, sequence_id: 'seq-own' })]);
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e17')).toMatchObject({ status: 'cancelled', context: { customer_name: 'Ada', _cancel_reason: 'sequence_not_owned' } });
  });

  it('enrollInSequence refuses a sequence the shop does not own', async () => {
    seed([]);
    await expect(enrollInSequence(db as never, SHARED_BIZ, 'seq-own', ADA)).rejects.toThrow('sequence_not_owned');
    expect(enrollments()).toHaveLength(0);
  });
});

describe('AT13/AT13b: one customer, one enrollment, whatever the phone form', () => {
  it('234… then +234… enrol once, stored as digits; each step is sent once', async () => {
    seed([]);
    await enrollInSequence(db as never, OWN_BIZ, 'seq-own', ADA, { customer_name: 'Ada' });
    await enrollInSequence(db as never, OWN_BIZ, 'seq-own', `+${ADA}`, { customer_name: 'Ada' });
    expect(enrollments()).toHaveLength(1);
    expect(enrollments()[0].customer_phone).toBe(ADA);
    await run();
    enrollments()[0].next_send_at = past();
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Hi Ada', 'Step two']);
  });

  it('with an active +234… row in place, enrolling 234… creates no second row', async () => {
    seed([enrollment('old', { customer_phone: `+${ADA}` })]);
    await enrollInSequence(db as never, OWN_BIZ, 'seq-own', ADA, { customer_name: 'Ada' });
    expect(enrollments()).toHaveLength(1);
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Hi Ada']);
  });

  it('an existing pair: the earlier-created row is kept, the later one cancelled as a duplicate; one send', async () => {
    seed([
      enrollment('later', { customer_phone: ADA, created_at: '2026-12-02T00:00:00.000Z' }),
      enrollment('earlier', { customer_phone: `+${ADA}`, created_at: '2026-12-01T00:00:00.000Z' }),
    ]);
    await run();
    expect(h.sends).toHaveLength(1);
    expect(row('later')).toMatchObject({ status: 'cancelled', context: { customer_name: 'Ada', _cancel_reason: 'duplicate' } });
    expect(row('earlier').current_step).toBe(1);
  });

  it('a created_at tie is broken by id', async () => {
    seed([
      enrollment('b-row', { customer_phone: ADA }),
      enrollment('a-row', { customer_phone: `+${ADA}` }),
    ]);
    await run();
    expect(h.sends).toHaveLength(1);
    expect(row('a-row').current_step).toBe(1);
    expect(row('b-row').status).toBe('cancelled');
  });
});

describe('AT14: a failed steps read is retried, never completed', () => {
  it('nothing sent and the row stays active at its step', async () => {
    seed([enrollment('e18')]);
    db.failReads.add('bot_sequence_steps');
    await run();
    expect(h.sends).toEqual([]);
    expect(row('e18')).toMatchObject({ status: 'active', current_step: 0, context: { customer_name: 'Ada' } });
  });
});

describe('AT21: internal state never reaches a message', () => {
  it('a {_skipped_steps} placeholder is left unfilled', async () => {
    seed([enrollment('e19', { context: { customer_name: 'Ada', _skipped_steps: [{ step: 9, at: 'x', reason: 'possibly_sent' }] } })]);
    (db.tables.bot_sequence_steps as Row[])[0].message_content = 'Hi {customer_name} {_skipped_steps}';
    await run();
    expect(h.sends.map(s => s.text)).toEqual(['Hi Ada {_skipped_steps}']);
  });
});

describe('AT15: the retired edge function sends nothing', () => {
  it('its handler makes no request and reports where sending moved', async () => {
    let handler: ((req: Request) => Response | Promise<Response>) | null = null;
    vi.stubGlobal('Deno', { env: { get: () => undefined }, serve: (fn: typeof handler) => { handler = fn; } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await import(resolve(__dirname, '../../supabase/functions/process-sequences/index.ts'));
    expect(handler).not.toBeNull();
    const res = await handler!(new Request('http://edge.invalid'));
    expect(await res.json()).toEqual({ disabled: true, moved_to: '/api/cron/process-sequences' });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
