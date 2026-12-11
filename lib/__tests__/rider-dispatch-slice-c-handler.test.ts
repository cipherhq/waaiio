/**
 * Rider dispatch slice C: the WhatsApp rider handler's routing and guards, through the real handler with a
 * scripted database and sender. The database functions themselves run for real in
 * rider-dispatch-slice-c.pg.test.ts.
 *
 *   ids       every button id round-trips; template whitelist; unknown rdr ids are "invalid"
 *   F36       an id typed as text is never a tap (falls through to the bot, nothing called)
 *   switch    off: nothing is claimed, no database function is called
 *   S14/F19   isRiderDispatchInbound decides the guard exemption before the bot runs
 *   S-W11c    invalid taps get at most 5 replies per number per hour
 *   F34       a job tap passes the tapped message id to the database; replies come from the shop, counted
 *   F44       four digits while a card PIN is expected are never a delivery code; digits never logged
 *   F58       "Leave <words>" naming no shop is ordinary chat
 *   F38       an escape word while holding a job gets S-W17c, then the bot runs
 *   F64       a reply naming the rider's live job comes from that job's shop, or from Waaiio
 *   M613      Max jobs / My jobs (F2, F5, F19-F23), full (S-MJ3/S-MJ3o), every live job named (F17, F18), S-MJ7,
 *             own-number rules (§2.8: F28-F33)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const h = vi.hoisted(() => ({
  on: true,
  rpc: [] as Array<{ fn: string; args: Row }>,
  rpcResult: {} as Record<string, unknown>,
  tables: {} as Record<string, Row[]>,
  logs: [] as string[],
  limitCount: 0,
  channelFor: {} as Record<string, string>,
  filters: [] as Array<{ table: string; method: string; args: unknown[] }>,
}));

vi.mock('@/lib/rider-dispatch/server', async (orig) => ({
  ...(await orig<Row>()),
  riderDispatchOn: async () => h.on,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: async (_k: string, max: number) => { h.limitCount += 1; return { allowed: h.limitCount <= max, remaining: 0, resetAt: 0 }; },
}));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { resolveByBusinessId = async (id: string) => ({ channel: { id: h.channelFor[id] ?? 'ch-1' } }); },
}));
vi.mock('@/lib/rider-dispatch/localize', () => ({ riderLocalizer: async () => async (t: string) => t, customerLocalizer: async () => async (t: string) => t }));
vi.mock('@/lib/rider-dispatch/outbox', () => ({ drainDispatchOutbox: async () => ({ claimed: 0, done: 0, retried: 0 }) }));
vi.mock('@/lib/rider-dispatch/customer-updates', () => ({ handleCustomerTap: async () => 'handled' }));
vi.mock('@/lib/url', () => ({ canonicalPublicOrigin: () => 'https://waaiio.com', buildShortMerchantLink: (c: string) => `https://waaiio.com/m/${c}` }));
vi.mock('@/lib/logger', () => {
  const rec = (...a: unknown[]) => { h.logs.push(JSON.stringify(a)); };
  const logger: Row = { debug: rec, info: rec, warn: rec, error: rec };
  logger.withContext = (ctx: unknown) => { h.logs.push(JSON.stringify(ctx)); return logger; };
  return { logger };
});

import {
  parseTap, isDispatchTemplatePayload, jobButton, inviteButton, customerButton, SHIFT_IDS, switchOffShop, leaveShop,
  leaveYes, stopShop, ownerPickShop, OWNER_IDS, maxJobsRow,
} from '@/lib/rider-dispatch/ids';
import { handleRiderDispatchInbound, isRiderDispatchInbound, clearRiderDispatchSwitchCache } from '@/lib/rider-dispatch/inbound';
import { RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';
import { hashInviteCode } from '@/lib/rider-dispatch/server';

const BIZ = '11111111-1111-4111-8111-111111111111';
const TOKEN = '22222222-2222-4222-8222-222222222222';
const RIDER = '2348012345678';

/** A chainable read: every filter is accepted; the table's scripted rows come back. */
function table(name: string) {
  const rows = () => h.tables[name] ?? [];
  const q: Row = {};
  for (const m of ['select', 'eq', 'in', 'is', 'gt', 'gte', 'order', 'limit']) {
    q[m] = (...args: unknown[]) => { h.filters.push({ table: name, method: m, args }); return q; };
  }
  q.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null });
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res);
  return q;
}
const db: Row = {
  from: (t: string) => table(t),
  rpc: async (fn: string, args: Row) => { h.rpc.push({ fn, args }); return { data: h.rpcResult[fn] ?? null, error: null }; },
};

function makeSender() {
  const sent: Array<{ via: string; msg: Row; bound: string | null }> = [];
  let bound: string | null = null;
  const s: Row = {
    bindBusiness: (id: string) => { bound = id; },
    enterPlatformDiscovery: () => { bound = null; },
    sendText: async (msg: Row) => { sent.push({ via: 'text', msg, bound }); return { messageId: 'w1' }; },
    sendButtons: async (msg: Row) => { sent.push({ via: 'buttons', msg, bound }); return { messageId: 'w2' }; },
    sendPlatformText: async (msg: Row) => { sent.push({ via: 'platform_text', msg, bound }); return { messageId: 'w3' }; },
    sendPlatformButtons: async (msg: Row) => { sent.push({ via: 'platform_buttons', msg, bound }); return { messageId: 'w4' }; },
    sendPlatformList: async (msg: Row) => { sent.push({ via: 'platform_list', msg, bound }); return { messageId: 'w5' }; },
  };
  return { s, sent };
}

const CHANNEL = { id: 'ch-1', channel_type: 'dedicated', business_id: BIZ };
const run = (sender: Row, text: string, messageType = 'text', tappedMessageId: string | null = null) =>
  handleRiderDispatchInbound({ supabase: db as never, sender: sender as never, from: RIDER, text, messageType, channel: CHANNEL, tappedMessageId });
/** Waaiio's shared number. */
const SHARED = { id: 'ch-shared', channel_type: 'shared', business_id: null };
const runShared = (sender: Row, text: string, messageType = 'text', tappedMessageId: string | null = null) =>
  handleRiderDispatchInbound({ supabase: db as never, sender: sender as never, from: RIDER, text, messageType, channel: SHARED, tappedMessageId });
/** The business ids a read of delivery_jobs was limited to (own-number rule, F28). */
const jobShopFilters = () => h.filters.filter(f => f.table === 'delivery_jobs' && f.method === 'in' && f.args[0] === 'business_id')
  .map(f => f.args[1]);

const riderRow = (status = 'active') => ({ id: 'staff-1', business_id: BIZ, rider_status: status, is_active: true,
  businesses: { name: 'Mama Put', bot_code: 'MAMAPUT' } });

afterEach(() => { vi.unstubAllEnvs(); });
beforeEach(() => {
  h.on = true; h.rpc = []; h.rpcResult = {}; h.tables = {}; h.logs = []; h.limitCount = 0; h.channelFor = {}; h.filters = [];
  clearRiderDispatchSwitchCache();
});

describe('ids', () => {
  it('every button id parses back to its action', () => {
    expect(parseTap(jobButton(TOKEN, 'accept'))).toEqual({ kind: 'job', offerToken: TOKEN, action: 'accept' });
    expect(parseTap(jobButton(TOKEN, 'show_pickup_code'))).toEqual({ kind: 'job', offerToken: TOKEN, action: 'show_pickup_code' });
    expect(parseTap(inviteButton(TOKEN, 'block'))).toEqual({ kind: 'invite', inviteId: TOKEN, action: 'block' });
    expect(parseTap(customerButton('a'.repeat(32), 'checkin_no'))).toEqual({ kind: 'customer', token: 'a'.repeat(32), action: 'checkin_no' });
    expect(parseTap(SHIFT_IDS.off)).toEqual({ kind: 'off' });
    expect(parseTap(SHIFT_IDS.switchOff)).toEqual({ kind: 'switch_off_list' });
    expect(parseTap(switchOffShop(BIZ))).toEqual({ kind: 'switch_off', businessId: BIZ });
    expect(parseTap(leaveShop(BIZ))).toEqual({ kind: 'leave', businessId: BIZ });
    expect(parseTap(leaveYes(BIZ))).toEqual({ kind: 'leave_yes', businessId: BIZ });
    expect(parseTap(stopShop('all'))).toEqual({ kind: 'stop', businessId: 'all' });
    expect(parseTap(ownerPickShop(BIZ))).toEqual({ kind: 'owner_pick', businessId: BIZ });
    expect(parseTap(OWNER_IDS.done)).toEqual({ kind: 'owner_done' });
  });
  it('unknown rdr ids are invalid; other text is not a dispatch id', () => {
    expect(parseTap('rdr:nonsense')).toEqual({ kind: 'invalid' });
    expect(parseTap(`rdr:${TOKEN}:zzz`)).toEqual({ kind: 'invalid' });
    expect(parseTap('hello')).toBeNull();
    expect(parseTap('txupdates_yes')).toBeNull();
  });
  it('the webhook template whitelist takes only invite buttons and the Track button', () => {
    expect(isDispatchTemplatePayload(inviteButton(TOKEN, 'accept'))).toBe(true);
    expect(isDispatchTemplatePayload(customerButton('b'.repeat(32), 'track'))).toBe(true);
    expect(isDispatchTemplatePayload(customerButton('b'.repeat(32), 'all_good'))).toBe(false);
    expect(isDispatchTemplatePayload(jobButton(TOKEN, 'accept'))).toBe(false);
    expect(isDispatchTemplatePayload(null)).toBe(false);
  });
});

describe('switch and claim (S13, S14, F19, F36)', () => {
  it('switch off: nothing is claimed and no database function runs', async () => {
    h.on = false;
    h.tables.business_staff = [riderRow()];
    const { s, sent } = makeSender();
    expect(await run(s, 'On duty')).toBe(false);
    expect(await run(s, jobButton(TOKEN, 'accept'), 'button', 'wamid.x')).toBe(false);
    expect(h.rpc).toEqual([]);
    expect(sent).toEqual([]);
    expect(await isRiderDispatchInbound(db as never, RIDER, 'On duty', 'text', 'ch-1')).toBe(false);
  });
  it('an id typed as text is not a tap', async () => {
    const { s, sent } = makeSender();
    expect(await run(s, jobButton(TOKEN, 'accept'), 'text')).toBe(false);
    expect(h.rpc).toEqual([]);
    expect(sent).toEqual([]);
    expect(await isRiderDispatchInbound(db as never, RIDER, jobButton(TOKEN, 'accept'), 'text', 'ch-1')).toBe(false);
  });
  it('join text (Owner 2026-12-10): the code alone answers the invite; the shop name in the text is never used', async () => {
    // A rider edits the prefilled text to name another shop: the invite is still found by its code only.
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'test-key-for-invite-hash');
    const { s } = makeSender();
    h.rpcResult.svc_rider_invite_respond = { reply: 'invalid' };
    await run(s, 'Deliver for Some Other Shop \u2014 press send to accept the invitation. Code: ABCDEFGHIJ');
    await run(s, 'RIDER JOIN abcdefghij');
    const calls = h.rpc.filter(c => c.fn === 'svc_rider_invite_respond');
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.args.p_code_hash).toBe(hashInviteCode('abcdefghij'));
      expect(c.args.p_action).toBe('accept');
      expect(JSON.stringify(c.args)).not.toContain('Other Shop');
    }
  });
  it('guard exemption: interactive ids and RIDER JOIN; rider words only as the handler claims them (r9.1 S14)', async () => {
    const guard = (text: string, type = 'text', channelId: string | null = 'ch-1') => isRiderDispatchInbound(db as never, RIDER, text, type, channelId);
    expect(await guard(jobButton(TOKEN, 'accept'), 'button')).toBe(true);
    expect(await guard('RIDER JOIN abcdefghij')).toBe(true);
    expect(await guard('Deliver for TestBiz \u2014 press send to accept the invitation. Code: abcdefghij')).toBe(true);
    expect(await guard('On duty')).toBe(false);
    expect(await guard('I want jollof')).toBe(false);
    // A riders row alone (pool rider, a left, declined or removed link, another number's shop) is not enough.
    h.tables.riders = [{ id: 'r1' }];
    expect(await guard('On duty')).toBe(false);
    expect(await guard('4821')).toBe(false);
    h.tables.business_staff = [riderRow('declined')];
    expect(await guard('On duty')).toBe(false);
    expect(await guard('Off duty')).toBe(false);
    expect(await guard('Leave')).toBe(false);
    // A live link here: the words the handler claims.
    h.tables.business_staff = [riderRow()];
    expect(await guard('On duty')).toBe(true);
    expect(await guard('Off duty')).toBe(true);
    expect(await guard('Leave')).toBe(true);
    expect(await guard('Leave Mama Put')).toBe(true);
    expect(await guard('leave it at the gate')).toBe(false);
    // Without the inbound number nothing typed is exempt.
    expect(await guard('On duty', 'text', null)).toBe(false);
    // Four digits: only with a job waiting for its code, and never while a card PIN step is open.
    h.tables.delivery_jobs = [{ id: 'job-1', business_id: BIZ }];
    h.tables.bot_sessions = [];
    expect(await guard('4821')).toBe(true);
    h.tables.bot_sessions = [{ current_step: 'verify_card_pin', session_data: {} }];
    expect(await guard('4821')).toBe(false);
    expect(h.rpc).toEqual([]);
  });
  it('the guard exempts exactly what the handler claims, case by case (S13 = S14)', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    const cases: Array<{ name: string; staff: Row[]; jobs?: Row[]; pin?: boolean; elsewhere?: boolean; text: string }> = [
      { name: 'stranger On duty', staff: [], text: 'On duty' },
      { name: 'active On duty', staff: [riderRow()], text: 'On duty' },
      { name: 'invited On duty', staff: [riderRow('invited')], text: 'On duty' },
      { name: 'left On duty', staff: [riderRow('left')], text: 'On duty' },
      { name: 'removed On duty', staff: [riderRow('removed')], text: 'On duty' },
      { name: 'active elsewhere On duty', staff: [riderRow()], elsewhere: true, text: 'On duty' },
      { name: 'active elsewhere Off duty', staff: [riderRow()], elsewhere: true, text: 'Off duty' },
      { name: 'paused Off duty', staff: [riderRow('paused')], text: 'Off duty' },
      { name: 'left Off duty', staff: [riderRow('left')], text: 'Off duty' },
      { name: 'Leave named', staff: [riderRow(), { ...riderRow(), id: 'staff-2', business_id: OTHER, businesses: { name: 'Suya Spot', bot_code: 'SUYA' } }], text: 'Leave Suya Spot' },
      { name: 'Leave chat', staff: [riderRow()], text: 'Leave it at the gate' },
      { name: 'digits, job waiting', staff: [], jobs: [{ id: 'job-1', business_id: BIZ }], text: '1234' },
      { name: 'digits, no job', staff: [], jobs: [], text: '1234' },
      { name: 'digits, card PIN open', staff: [], jobs: [{ id: 'job-1', business_id: BIZ }], pin: true, text: '1234' },
    ];
    for (const c of cases) {
      h.tables = { business_staff: c.staff, delivery_jobs: c.jobs ?? [], bot_sessions: c.pin ? [{ current_step: 'verify_card_pin', session_data: {} }] : [],
        businesses: [{ id: BIZ, name: 'Mama Put' }] };
      h.channelFor = c.elsewhere ? { [BIZ]: 'ch-other' } : {};
      h.rpcResult = { svc_rider_clock_in: { on: [BIZ] }, svc_rider_clock_out: { off: [BIZ] },
        svc_dispatch_delivery_code: { reply: 'code_wrong', tries_left: 2, business_id: BIZ } };
      const exempt = await isRiderDispatchInbound(db as never, RIDER, c.text, 'text', 'ch-1');
      const { s } = makeSender();
      const claimed = await run(s, c.text);
      expect({ case: c.name, exempt }).toEqual({ case: c.name, exempt: claimed });
    }
  });
  it('a plain customer message is never claimed', async () => {
    const { s, sent } = makeSender();
    expect(await run(s, 'I want to order rice')).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('taps', () => {
  it('invalid taps: at most 5 replies an hour, each from Waaiio', async () => {
    const { s, sent } = makeSender();
    for (let i = 0; i < 7; i += 1) expect(await run(s, 'rdr:nonsense', 'button')).toBe(true);
    expect(sent).toHaveLength(5);
    expect(sent.every(x => x.via === 'platform_text' && x.msg.text === RIDER_WA.invalid && x.bound === null)).toBe(true);
  });
  it('a job tap sends the tapped message id; the reply comes from the shop as a counted service message', async () => {
    h.rpcResult.svc_dispatch_rider_action = { reply: 'taken', business_id: BIZ };
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    const { s, sent } = makeSender();
    expect(await run(s, jobButton(TOKEN, 'accept'), 'button', 'wamid.offer')).toBe(true);
    const call = h.rpc.find(c => c.fn === 'svc_dispatch_rider_action')!;
    expect(call.args).toMatchObject({ p_offer_token: TOKEN, p_phone: RIDER, p_channel_id: 'ch-1', p_action: 'accept', p_context_message_id: 'wamid.offer' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ via: 'text', bound: BIZ, msg: { text: RIDER_WA.taken, messageCategory: 'service' } });
    expect(sent[0].msg.billingPurpose).toBeUndefined();
  });
  it('full (S-MJ3) on Waaiio\'s number gives counts, never a job; on a shop\'s own number S-MJ3o (F8, F31)', async () => {
    h.rpcResult.svc_dispatch_rider_action = { reply: 'busy', business_id: BIZ, held: 2, max_jobs: 2 };
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-SAME-1' } }];
    let r = makeSender();
    expect(await runShared(r.s, jobButton(TOKEN, 'accept'), 'button', 'wamid.offer')).toBe(true);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ via: 'text', bound: BIZ, msg: { text: RIDER_WA.full(2, 2) } });
    expect(RIDER_WA.full(2, 2)).toBe('You have 2 jobs and your limit is 2. Finish one first, or send *Max jobs* to change it.');
    expect(RIDER_WA.full(1, 1)).toBe('You have 1 job and your limit is 1. Finish one first, or send *Max jobs* to change it.');
    r = makeSender();
    expect(await run(r.s, jobButton(TOKEN, 'accept'), 'button', 'wamid.offer')).toBe(true);
    expect(r.sent).toEqual([{ via: 'text', bound: BIZ, msg: { to: RIDER, text: "You can't take this job right now.", messageCategory: 'service' } }]);
  });
  it('Off duty on Waaiio\'s number names every live job; with another shop\'s, as Waaiio (F18, F64)', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    h.channelFor[BIZ] = 'ch-shared';
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-SAME-2' } },
      { business_id: OTHER, orders: { reference_code: 'WA-OTHER-2' } }];
    h.rpcResult.svc_rider_clock_out = { off: [BIZ], live_job: 'job-x', live_jobs: ['job-x', 'job-y'] };
    let r = makeSender();
    expect(await runShared(r.s, 'Off duty')).toBe(true);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ via: 'platform_text', bound: null });
    expect(r.sent[0].msg.text).toContain(RIDER_WA.keepJobs(['WA-SAME-2', 'WA-OTHER-2']));
    expect(RIDER_WA.keepJobs(['A', 'B'])).toBe('You still have jobs A, B. Please finish them.');
    // One job: S-W17b with one ref (on Waaiio's number the reply is Waaiio's, as today).
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-SAME-2' } }];
    h.rpcResult.svc_rider_clock_out = { off: [BIZ], live_job: 'job-x', live_jobs: ['job-x'] };
    r = makeSender();
    expect(await runShared(r.s, 'Off duty')).toBe(true);
    expect(r.sent[0]).toMatchObject({ via: 'platform_text', bound: null });
    expect(r.sent[0].msg.text).toContain(RIDER_WA.keepJob('WA-SAME-2'));
  });
  it('Off duty on a shop\'s own number reads only that shop\'s jobs; with none of them, S-W17 alone (F32)', async () => {
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-SAME-3' } }];
    h.rpcResult.svc_rider_clock_out = { off: [BIZ], live_job: 'job-x', live_jobs: ['job-x', 'job-other-shop'] };
    let r = makeSender();
    expect(await run(r.s, 'Off duty')).toBe(true);
    expect(jobShopFilters()).toEqual([[BIZ]]);
    expect(r.sent[0]).toMatchObject({ via: 'text', bound: BIZ });
    expect(r.sent[0].msg.text).toBe([RIDER_WA.offDuty(['Mama Put']), RIDER_WA.keepJob('WA-SAME-3')].join('\n\n'));
    h.tables.delivery_jobs = []; // the rider's only live job is another shop's: never read, never named here
    r = makeSender();
    expect(await run(r.s, 'Off duty')).toBe(true);
    expect(r.sent[0].msg.text).toBe(RIDER_WA.offDuty(['Mama Put']));
  });
  it('a refused job tap ("invalid") gets the invalid-button reply', async () => {
    h.rpcResult.svc_dispatch_rider_action = { reply: 'invalid' };
    const { s, sent } = makeSender();
    expect(await run(s, jobButton(TOKEN, 'delivered'), 'button', 'wamid.other')).toBe(true);
    expect(sent.map(x => x.msg.text)).toEqual([RIDER_WA.invalid]);
  });
});

describe('typed words', () => {
  it('four digits while a card PIN is expected are left to the PIN step; the digits are never logged', async () => {
    h.tables.delivery_jobs = [{ id: 'job-1', business_id: BIZ }];
    h.tables.bot_sessions = [{ current_step: 'verify_card_pin', session_data: {} }];
    const { s, sent } = makeSender();
    expect(await run(s, '4821')).toBe(false);
    expect(h.rpc.find(c => c.fn === 'svc_dispatch_delivery_code')).toBeUndefined();
    expect(sent).toEqual([]);
    expect(h.logs.join(' ')).not.toContain('4821');
  });
  it('four digits from the rider of a job waiting for its code go to the database once, with no job id (F15)', async () => {
    h.tables.delivery_jobs = [{ id: 'job-1', business_id: BIZ, orders: { reference_code: 'WA-OR-9' } }];
    h.tables.bot_sessions = [];
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    h.rpcResult.svc_dispatch_delivery_code = { reply: 'code_wrong', tries_left: 2, business_id: BIZ, job_id: 'job-1' };
    const { s, sent } = makeSender();
    expect(await run(s, '1234')).toBe(true);
    const calls = h.rpc.filter(c => c.fn === 'svc_dispatch_delivery_code');
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toMatchObject({ p_phone: RIDER, p_channel_id: 'ch-1', p_web_session_id: null, p_job_id: null });
    expect(sent[0].msg.text).toBe(RIDER_WA.codeWrong('WA-OR-9', 2));
    expect(sent[0].msg.text).toBe("That code isn't right for order WA-OR-9. 2 tries left.");
    expect(h.logs.join(' ')).not.toContain('1234');
  });
  it('a code that is not for the job last tapped Delivered: S-MJ7 from that job\'s shop, naming no order (F15)', async () => {
    h.tables.delivery_jobs = [{ id: 'job-1', business_id: BIZ, orders: { reference_code: 'WA-OR-9' } }];
    h.tables.bot_sessions = [];
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    h.rpcResult.svc_dispatch_delivery_code = { ok: false, reply: 'tap_delivered', business_id: BIZ };
    const { s, sent } = makeSender();
    expect(await run(s, '1234')).toBe(true);
    expect(sent).toEqual([{ via: 'text', bound: BIZ, msg: { to: RIDER, text: "Tap *Delivered* on the order you're at, then type its code.",
      messageCategory: 'service' } }]);
  });
  it('code prompt, time up and too many codes name their order (F17)', async () => {
    h.tables.delivery_jobs = [{ id: 'job-1', business_id: BIZ, orders: { reference_code: 'WA-OR-7' } }];
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    h.rpcResult.svc_dispatch_rider_action = { reply: 'code_prompt', business_id: BIZ, job_id: 'job-1' };
    let r = makeSender();
    expect(await run(r.s, jobButton(TOKEN, 'delivered'), 'button', 'wamid.job')).toBe(true);
    expect(r.sent[0].msg.text).toBe('Ask the customer for their 4-digit delivery code for order WA-OR-7 and type it here.');
    h.tables.bot_sessions = [];
    h.rpcResult.svc_dispatch_delivery_code = { reply: 'code_time_up', business_id: BIZ, job_id: 'job-1' };
    r = makeSender();
    expect(await run(r.s, '1234')).toBe(true);
    expect(r.sent[0].msg.text).toBe("The code time for order WA-OR-7 ran out. Tap *Delivered* again when you're with the customer.");
    h.rpcResult.svc_dispatch_delivery_code = { reply: 'code_locked', business_id: BIZ, job_id: 'job-1' };
    r = makeSender();
    expect(await run(r.s, '1234')).toBe(true);
    expect(r.sent[0].msg.text).toBe('Too many wrong codes for order WA-OR-7. Mama Put will confirm this delivery.');
  });
  it('four digits from anyone without a job waiting for a code are not claimed', async () => {
    h.tables.delivery_jobs = [];
    const { s } = makeSender();
    expect(await run(s, '1234')).toBe(false);
    expect(h.rpc).toEqual([]);
  });
  it('"Leave <words>" that names no shop here is ordinary chat', async () => {
    h.tables.business_staff = [riderRow()];
    const { s, sent } = makeSender();
    expect(await run(s, 'leave it at the gate')).toBe(false);
    expect(sent).toEqual([]);
    expect(await run(s, 'Leave')).toBe(true);
    expect(sent[0].msg.body).toBe(RIDER_WA.leaveAsk('Mama Put'));
  });
  it('On duty from someone with no rider link is the normal bot (F13)', async () => {
    h.tables.business_staff = [];
    const { s, sent } = makeSender();
    expect(await run(s, 'On duty')).toBe(false);
    expect(sent).toEqual([]);
  });
  it('On duty for a shop on another number points there and starts no shift (S-W8)', async () => {
    h.tables.business_staff = [riderRow()];
    h.channelFor[BIZ] = 'ch-other';
    const { s, sent } = makeSender();
    expect(await run(s, 'On duty')).toBe(true);
    expect(h.rpc.find(c => c.fn === 'svc_rider_clock_in')).toBeUndefined();
    expect(sent[0].msg.text).toBe(RIDER_WA.ownNumber('Mama Put', 'https://waaiio.com/m/MAMAPUT'));
  });
  it('an escape word while holding two jobs of this shop gets one S-W17c line per job (F18)', async () => {
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-OR-1' } }, { business_id: BIZ, orders: { reference_code: 'WA-OR-2' } }];
    const { s, sent } = makeSender();
    expect(await run(s, 'cancel')).toBe(false);
    expect(jobShopFilters()).toEqual([[BIZ]]);
    expect(sent).toEqual([{ via: 'text', bound: BIZ, msg: { to: RIDER, messageCategory: 'service',
      text: [RIDER_WA.giveBack('WA-OR-1', 'Mama Put'), RIDER_WA.giveBack('WA-OR-2', 'Mama Put')].join('\n') } }]);
  });
  it('an escape word while holding a job gets S-W17c and the bot still runs (F38)', async () => {
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-OR-1' } }];
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    const { s, sent } = makeSender();
    expect(await run(s, 'cancel')).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.text).toBe(RIDER_WA.giveBack('WA-OR-1', 'Mama Put'));
    expect(h.rpc).toEqual([]);
  });
});

describe('Max jobs and My jobs (M613: F2, F5, F6, F19-F23, F29, F30)', () => {
  const sharedShop = () => { h.channelFor[BIZ] = 'ch-shared'; h.tables.whatsapp_channels = [{ channel_type: 'shared' }]; };
  it('Max jobs on Waaiio\'s number: ten rows, the current one marked (now), sent as Waaiio', async () => {
    sharedShop();
    h.tables.business_staff = [riderRow()];
    h.tables.riders = [{ max_jobs: 3 }];
    expect(await isRiderDispatchInbound(db as never, RIDER, 'Max jobs', 'text', 'ch-shared')).toBe(true);
    const { s, sent } = makeSender();
    expect(await runShared(s, 'max jobs')).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ via: 'platform_list', bound: null });
    expect(sent[0].msg.body).toBe('🛵 How many jobs can you carry at once?');
    const items = sent[0].msg.items as Array<{ title: string; postbackText: string }>;
    expect(items.map(i => i.title)).toEqual(['1 job', '2 jobs', '3 jobs (now)', '4 jobs', '5 jobs', '6 jobs', '7 jobs', '8 jobs', '9 jobs', '10 jobs']);
    expect(items.every(i => i.title.length <= 24)).toBe(true);
    expect(items.map(i => i.postbackText)).toEqual(Array.from({ length: 10 }, (_, i) => maxJobsRow(i + 1)));
  });
  it('a row tap saves through the database (S-MJ2); a refused save is the invalid-button reply; typed ids never act', async () => {
    h.rpcResult.svc_rider_set_max_jobs = { ok: true, reply: 'saved', max_jobs: 4 };
    let r = makeSender();
    expect(await runShared(r.s, maxJobsRow(4), 'list')).toBe(true);
    expect(h.rpc.find(c => c.fn === 'svc_rider_set_max_jobs')!.args).toEqual({ p_phone: RIDER, p_channel_id: 'ch-shared', p_web_session_id: null, p_max: 4 });
    expect(r.sent[0]).toMatchObject({ via: 'platform_text', msg: { text: '✅ Saved. You can hold up to 4 jobs at once.' } });
    expect(RIDER_WA.maxJobsSaved(1)).toBe("✅ Saved. You'll get one job at a time.");
    h.rpcResult.svc_rider_set_max_jobs = { ok: false, reply: 'invalid' };
    r = makeSender();
    expect(await runShared(r.s, maxJobsRow(4), 'list')).toBe(true);
    expect(r.sent.map(x => x.msg.text)).toEqual([RIDER_WA.invalid]);
    h.rpc = [];
    r = makeSender();
    expect(await runShared(r.s, maxJobsRow(4), 'text')).toBe(false);
    expect(h.rpc).toEqual([]);
    expect(parseTap('rdr:mx:11')).toEqual({ kind: 'invalid' });
    expect(parseTap('rdr:mx:0')).toEqual({ kind: 'invalid' });
  });
  it('a rider whose shops all use their own numbers is answered on Waaiio\'s number (F5, no loop)', async () => {
    h.channelFor[BIZ] = 'ch-own';
    h.tables.whatsapp_channels = [{ channel_type: 'shared' }];
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [];
    expect(await isRiderDispatchInbound(db as never, RIDER, 'My jobs', 'text', 'ch-shared')).toBe(true);
    const { s, sent } = makeSender();
    expect(await runShared(s, 'My jobs')).toBe(true);
    expect(sent).toEqual([{ via: 'platform_text', bound: null, msg: { to: RIDER, text: 'You have no jobs right now.' } }]);
  });
  it('not a rider anywhere: Max jobs / My jobs are the normal bot', async () => {
    h.tables.business_staff = [];
    h.tables.whatsapp_channels = [{ channel_type: 'shared' }];
    expect(await isRiderDispatchInbound(db as never, RIDER, 'Max jobs', 'text', 'ch-shared')).toBe(false);
    const { s, sent } = makeSender();
    expect(await runShared(s, 'My jobs')).toBe(false);
    expect(await run(s, 'Max jobs')).toBe(false);
    expect(sent).toEqual([]);
  });
  it('My jobs on Waaiio\'s number: three groups across shops, areas only, no customer name or phone (S-MJ4)', async () => {
    sharedShop();
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [
      { id: 'j1', business_id: BIZ, status: 'accepted', businesses: { name: 'Mama Put', timezone: null },
        orders: { reference_code: 'OR-1234', delivery_zone_name: 'Lekki (Island)', delivery_address: '12 Admiralty Way, Lekki' } },
      { id: 'j2', business_id: 'b2', status: 'awaiting_code', businesses: { name: "Bola's Kitchen", timezone: null },
        orders: { reference_code: 'OR-5678', delivery_address: '3 Allen Ave, Ikeja' } },
    ];
    const { s, sent } = makeSender();
    expect(await runShared(s, 'My jobs')).toBe(true);
    const text = sent[0].msg.text as string;
    expect(sent[0]).toMatchObject({ via: 'platform_text', bound: null });
    expect(text.startsWith('📋 *Your jobs*\n\n*To pick up*\n• Mama Put · OR-1234 · ')).toBe(true);
    expect(text).toContain("*Picked up*\n• Bola's Kitchen · OR-5678");
    expect(text).not.toContain('Admiralty');
    expect(text).not.toContain('Allen');
  });
  it('on a shop\'s own number: Max jobs is S-MJ6b only; My jobs is that shop\'s jobs then S-MJ6 (F29, F30)', async () => {
    h.tables.business_staff = [riderRow()];
    h.tables.riders = [{ max_jobs: 3 }];
    h.tables.delivery_jobs = [{ id: 'j1', business_id: BIZ, status: 'picked_up', businesses: { name: 'Mama Put', timezone: null },
      orders: { reference_code: 'OR-1' } }];
    let r = makeSender();
    expect(await run(r.s, 'Max jobs')).toBe(true);
    expect(r.sent).toEqual([{ via: 'text', bound: BIZ, msg: { to: RIDER, messageCategory: 'service',
      text: 'To change how many jobs you carry, send *Max jobs* to Waaiio or open waaiio.com/rider.' } }]);
    expect(h.rpc).toEqual([]);
    r = makeSender();
    expect(await run(r.s, 'My jobs')).toBe(true);
    expect(jobShopFilters()).toEqual([[BIZ], [BIZ]]);
    expect(r.sent[0]).toMatchObject({ via: 'text', bound: BIZ });
    expect(r.sent[0].msg.text).toBe('📋 *Your jobs*\n\n*Picked up*\n• Mama Put · OR-1\n\n'
      + 'To see all your jobs, send *My jobs* to Waaiio or open waaiio.com/rider.');
    h.tables.delivery_jobs = [];
    r = makeSender();
    expect(await run(r.s, 'My jobs')).toBe(true);
    expect(r.sent[0].msg.text).toBe('To see all your jobs, send *My jobs* to Waaiio or open waaiio.com/rider.');
  });
  it('the On duty hint is added on Waaiio\'s number only (F6, F32)', async () => {
    sharedShop();
    h.tables.business_staff = [riderRow()];
    h.rpcResult.svc_rider_clock_in = { on: [BIZ] };
    let r = makeSender();
    expect(await runShared(r.s, 'On duty')).toBe(true);
    expect(r.sent[0].msg.body).toBe([RIDER_WA.onDutyMany(['Mama Put']), 'Send *Max jobs* to carry more than one job.'].join('\n\n'));
    h.channelFor = {};
    r = makeSender();
    expect(await run(r.s, 'On duty')).toBe(true);
    expect(r.sent[0].msg.body).toBe(RIDER_WA.onDutyOne('Mama Put'));
  });
});
