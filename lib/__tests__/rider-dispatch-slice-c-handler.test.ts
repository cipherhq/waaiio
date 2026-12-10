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
  leaveYes, stopShop, ownerPickShop, OWNER_IDS,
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
  for (const m of ['select', 'eq', 'in', 'is', 'gt', 'order', 'limit']) q[m] = () => q;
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

const riderRow = (status = 'active') => ({ id: 'staff-1', business_id: BIZ, rider_status: status, is_active: true,
  businesses: { name: 'Mama Put', bot_code: 'MAMAPUT' } });

afterEach(() => { vi.unstubAllEnvs(); });
beforeEach(() => {
  h.on = true; h.rpc = []; h.rpcResult = {}; h.tables = {}; h.logs = []; h.limitCount = 0; h.channelFor = {};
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
  it('busy (S-W11e) names the live job only from that job\'s shop; another shop\'s reference goes as Waaiio (F64)', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    h.rpcResult.svc_dispatch_rider_action = { reply: 'busy', business_id: BIZ };
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    h.tables.delivery_jobs = [{ business_id: OTHER, orders: { reference_code: 'WA-OTHER-1' } }];
    let r = makeSender();
    expect(await run(r.s, jobButton(TOKEN, 'accept'), 'button', 'wamid.offer')).toBe(true);
    expect(r.sent).toEqual([{ via: 'platform_text', bound: null, msg: { to: RIDER, text: RIDER_WA.busy('WA-OTHER-1') } }]);
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-SAME-1' } }];
    r = makeSender();
    expect(await run(r.s, jobButton(TOKEN, 'accept'), 'button', 'wamid.offer')).toBe(true);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ via: 'text', bound: BIZ, msg: { text: RIDER_WA.busy('WA-SAME-1') } });
  });
  it('Off duty with another shop\'s live job: S-W17 + S-W17b go as Waaiio, not from this shop (F64)', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    h.tables.business_staff = [riderRow()];
    h.tables.delivery_jobs = [{ business_id: OTHER, orders: { reference_code: 'WA-OTHER-2' } }];
    h.rpcResult.svc_rider_clock_out = { off: [BIZ], live_job: 'job-x' };
    let r = makeSender();
    expect(await run(r.s, 'Off duty')).toBe(true);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ via: 'platform_text', bound: null });
    expect(r.sent[0].msg.text).toContain(RIDER_WA.keepJob('WA-OTHER-2'));
    // The same shop's own job: from the shop.
    h.tables.delivery_jobs = [{ business_id: BIZ, orders: { reference_code: 'WA-SAME-2' } }];
    r = makeSender();
    expect(await run(r.s, 'Off duty')).toBe(true);
    expect(r.sent[0]).toMatchObject({ via: 'text', bound: BIZ });
    expect(r.sent[0].msg.text).toContain(RIDER_WA.keepJob('WA-SAME-2'));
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
  it('four digits from the rider of a job waiting for its code go to the database once', async () => {
    h.tables.delivery_jobs = [{ id: 'job-1', business_id: BIZ }];
    h.tables.bot_sessions = [];
    h.tables.businesses = [{ id: BIZ, name: 'Mama Put' }];
    h.rpcResult.svc_dispatch_delivery_code = { reply: 'code_wrong', tries_left: 2, business_id: BIZ };
    const { s, sent } = makeSender();
    expect(await run(s, '1234')).toBe(true);
    expect(h.rpc.filter(c => c.fn === 'svc_dispatch_delivery_code')).toHaveLength(1);
    expect(sent[0].msg.text).toBe(RIDER_WA.codeWrong(2));
    expect(h.logs.join(' ')).not.toContain('1234');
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
