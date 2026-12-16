/**
 * Rider dispatch slice C hardening (r9.1 S13, test plan row S13): where the rider hooks sit in the real
 * BotService.handleMessage, and that a customer's ordinary message is unchanged by them.
 *
 *   order     rate limit → suspension → (maintenance) → launch opt-in → txupdates_ → RIDER → updates opt-in →
 *             pause/repeat guard → routing; a claimed message stops at the rider hook
 *   wins      STOP, START, the rate limit, a suspension, maintenance and a txupdates_ tap all win over the
 *             rider hook (it is never asked); STOP runs the rider STOP step only after the STOP reply
 *   internal  a re-entry (_internalProvenance) never reaches either hook
 *   unchanged a customer's "Hi" and a free-text order get the same replies and the same writes with dispatch
 *             on (the real rider handler runs) as with dispatch off
 *
 * Every step that is not under test is the real code; the steps whose position is under test record their
 * call (and, where stated, call through to the real function). Data in an in-memory database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from './helpers/memory-db';

type Row = Record<string, any>;
const h = vi.hoisted(() => ({
  order: [] as string[],
  claim: false,
  real: false,
  rateOk: true,
  suspended: false,
  ignore: true,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: vi.fn(async (key: string) => {
    if (key.startsWith('bot:')) h.order.push('rate_limit');
    return { allowed: key.startsWith('bot:') ? h.rateOk : true, remaining: 19, resetAt: Date.now() + 60000 };
  }),
  checkRateLimit: vi.fn().mockReturnValue({ allowed: true, remaining: 19, resetAt: Date.now() + 60000 }),
}));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 20 }),
  getPlatformSettingsSync: vi.fn().mockReturnValue({ abuse_cooldown_soft_minutes: 5, abuse_cooldown_hard_minutes: 30, customer_repeat_message_limit: 3 }),
}));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]) }));
vi.mock('@/lib/bot/launch-optin', () => ({
  handleLaunchOptIn: vi.fn(async () => { h.order.push('launch_optin'); return false; }),
}));
vi.mock('@/lib/customer-suspension', async (orig) => ({
  ...(await orig<Row>()),
  gateSuspendedCustomer: vi.fn(async () => { h.order.push('suspension'); return h.suspended; }),
}));
vi.mock('@/lib/bot/transaction-followups', async (orig) => ({
  ...(await orig<Row>()),
  handleTransactionFollowupTap: vi.fn(async () => { h.order.push('txupdates'); return true; }),
}));
vi.mock('@/lib/bot/customer-updates-optin', async (orig) => {
  const real = await orig<Row>();
  return { ...real, handleUpdatesOptInTap: vi.fn(async (...a: unknown[]) => { h.order.push('updates_optin'); return real.handleUpdatesOptInTap(...a); }) };
});
vi.mock('@/lib/messaging/customer-message-guard', async (orig) => {
  const real = await orig<Row>();
  return { ...real, recordCustomerInbound: vi.fn(async () => { h.order.push('pause_guard'); return { ignore: h.ignore, pausedNoticeDue: false }; }) };
});
vi.mock('@/lib/rider-dispatch/inbound', async (orig) => {
  const real = await orig<Row>();
  return {
    ...real,
    handleRiderDispatchInbound: vi.fn(async (m: unknown) => { h.order.push('rider'); return h.real ? real.handleRiderDispatchInbound(m) : h.claim; }),
    riderAfterStop: vi.fn(async (m: unknown) => { h.order.push('rider_stop'); if (h.real) await real.riderAfterStop(m); }),
  };
});

import { BotService } from '../bot/bot.service';
import { clearRiderDispatchSwitchCache } from '@/lib/rider-dispatch/inbound';

const BIZ = '11111111-1111-4111-8111-111111111111';
const PHONE = '2348012345678';
const CHANNEL = { id: 'ch-ng', channel_type: 'shared', business_id: null };

function setup(opts: { maintenance?: boolean; dispatchOn?: boolean } = {}) {
  const db: any = createMemoryDb({
    platform_settings: [{ key: 'maintenance_mode', value: opts.maintenance === true }, { key: 'rider_dispatch_enabled', value: opts.dispatchOn === true }],
    businesses: [{ id: BIZ, name: 'Mama Put Kitchen', subscription_tier: 'growth', is_whitelabel: false, country_code: 'NG' }],
    bot_sessions: [], customer_profiles: [], customer_consents: [], messaging_opt_outs: [], launch_subscribers: [],
    whatsapp_channels: [{ id: 'ch-ng', phone_number_id: 'pnid-shared', channel_type: 'shared', is_active: true, country_code: 'NG' }],
    business_staff: [], delivery_jobs: [], rider_add_drafts: [], riders: [],
  });
  db.rpc = vi.fn().mockResolvedValue({ data: null, error: null });
  db.storage = { from: vi.fn() };
  const reads: string[] = [];
  const from = db.from.bind(db);
  db.from = (t: string) => { reads.push(t); return from(t); };
  const sent: Array<{ via: string; msg: Row }> = [];
  const rec = (via: string) => vi.fn(async (msg: Row) => {
    sent.push({ via, msg }); h.order.push('send');
    return { success: true, messageId: `w-${sent.length}` };
  });
  const sender: any = {
    sendText: rec('text'), sendButtons: rec('buttons'), sendList: rec('list'), sendTemplate: rec('template'),
    sendImage: rec('image'), sendDocument: rec('document'), sendAudio: rec('audio'),
    sendPlatformText: rec('platform_text'), sendPlatformButtons: rec('platform_buttons'), sendPlatformList: rec('platform_list'),
    bindBusiness: vi.fn(), enterPlatformDiscovery: vi.fn(),
    get boundBusinessId() { return undefined; },
  };
  const standalone: any = {
    loadWhatsAppConfigBundle: vi.fn().mockResolvedValue({ templates: { greeting: 'Welcome!' }, welcome_buttons: [], auto_reply_enabled: false, business_hours: null, alias: null }),
    checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true, isWhitelabel: false }),
    fillTemplate: vi.fn((t: string) => t), getBotAlias: vi.fn().mockResolvedValue(null),
  };
  const intelligence: any = {
    isTimedOut: vi.fn(() => ({ timedOut: false, remaining: 0 })), containsProfanity: vi.fn(() => false),
    recordProfanity: vi.fn(() => ({ timeout: false, warn: false, message: '' })), recordGibberish: vi.fn(() => ({ timeout: false, warn: false, message: '' })),
    resetAbuse: vi.fn(), getHelpText: vi.fn(() => 'Help'), getPersonaGreeting: vi.fn((_a: string, n: string) => `Hi from ${n}`),
    getContextualHelp: vi.fn(() => 'Help'),
  };
  const bot = new BotService(db, sender, standalone, intelligence, s => s, CHANNEL, null);
  return { db, bot, sender, sent, reads };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.order = []; h.claim = false; h.real = false; h.rateOk = true; h.suspended = false; h.ignore = true;
  clearRiderDispatchSwitchCache();
});

describe('S13: the rider hook sits after the gates and before the updates opt-in and the pause guard', () => {
  it('an unclaimed message passes the rider hook, then the updates opt-in and the pause guard run', async () => {
    const { bot } = setup();
    await bot.handleMessage(PHONE, 'I want jollof', 'text', 'pnid-shared');
    expect(h.order).toEqual(['rate_limit', 'suspension', 'launch_optin', 'rider', 'updates_optin', 'pause_guard']);
  });
  it('a claimed message stops at the rider hook: no opt-in, no pause guard, no session, no bot reply', async () => {
    h.claim = true;
    const { bot, db, sent } = setup();
    await bot.handleMessage(PHONE, 'On duty', 'text', 'pnid-shared');
    expect(h.order).toEqual(['rate_limit', 'suspension', 'launch_optin', 'rider']);
    expect(db.writes.filter((w: Row) => w.table === 'bot_sessions')).toEqual([]);
    expect(db.rpc.mock.calls.map((c: unknown[]) => c[0])).not.toContain('update_session_cas');
    expect(sent).toEqual([]);
  });
  it('STOP is handled by the STOP flow first; the rider STOP step runs after it; the rider hook is never asked', async () => {
    h.claim = true;
    const { bot } = setup();
    await bot.handleMessage(PHONE, 'STOP', 'text', 'pnid-shared');
    expect(h.order).not.toContain('rider');
    // The STOP flow's own reply goes first; the rider STOP step comes after it, and nothing else follows.
    expect(h.order.filter(x => x === 'rider_stop')).toHaveLength(1);
    expect(h.order.indexOf('send')).toBeGreaterThanOrEqual(0);
    expect(h.order.indexOf('send')).toBeLessThan(h.order.indexOf('rider_stop'));
  });
  it('START, the rate limit, a suspension, maintenance and a txupdates_ tap win: the rider hook is never asked', async () => {
    h.claim = true;
    let s = setup();
    await s.bot.handleMessage(PHONE, 'START', 'text', 'pnid-shared');
    expect(h.order).not.toContain('rider');

    h.order = []; h.rateOk = false;
    s = setup();
    await s.bot.handleMessage(PHONE, 'On duty', 'text', 'pnid-shared');
    expect(h.order).toEqual(['rate_limit']);

    h.order = []; h.rateOk = true; h.suspended = true;
    s = setup();
    await s.bot.handleMessage(PHONE, 'On duty', 'text', 'pnid-shared');
    expect(h.order).toEqual(['rate_limit', 'suspension']);

    h.order = []; h.suspended = false;
    s = setup({ maintenance: true });
    await s.bot.handleMessage(PHONE, 'On duty', 'text', 'pnid-shared');
    expect(h.order).toEqual(['rate_limit', 'suspension', 'send']);
    expect(s.sent.map(x => x.via)).toEqual(['platform_text']);
    expect(String(s.sent[0].msg.text)).toContain('maintenance');

    h.order = [];
    s = setup();
    await s.bot.handleMessage(PHONE, 'txupdates_yes:abc', 'button', 'pnid-shared');
    expect(h.order).toEqual(['rate_limit', 'suspension', 'launch_optin', 'txupdates']);
  });
  it('a re-entry of the bot (_internalProvenance) reaches neither rider hook', async () => {
    h.claim = true;
    const { bot } = setup();
    await bot.handleMessage(PHONE, 'On duty', 'text', 'pnid-shared', undefined, undefined, undefined, 'pre_resolved');
    await bot.handleMessage(PHONE, 'STOP', 'text', 'pnid-shared', undefined, undefined, undefined, 'pre_resolved');
    expect(h.order).not.toContain('rider');
    expect(h.order).not.toContain('rider_stop');
  });
});

describe('S13: a customer message is unchanged by the rider hook (real handler, dispatch on vs off)', () => {
  const shape = (s: ReturnType<typeof setup>) => ({
    sent: s.sent.map(x => ({ via: x.via, body: x.msg.text ?? x.msg.body ?? null, buttons: (x.msg.buttons ?? []).map((b: Row) => b.id) })),
    writes: s.db.writes.map((w: Row) => `${w.kind}:${w.table}`),
    rpcs: s.db.rpc.mock.calls.map((c: unknown[]) => c[0]),
  });
  for (const text of ['Hi', 'I want two plates of jollof rice', 'menu', '1234', 'On duty']) {
    it(`"${text}" from a customer with no rider link gets the same replies and writes`, async () => {
      h.real = true; h.ignore = false;
      const off = setup({ dispatchOn: false });
      await off.bot.handleMessage(PHONE, text, 'text', 'pnid-shared');
      const offOrder = h.order;

      h.order = [];
      clearRiderDispatchSwitchCache();
      const on = setup({ dispatchOn: true });
      await on.bot.handleMessage(PHONE, text, 'text', 'pnid-shared');

      expect(h.order).toEqual(offOrder);
      expect(shape(on)).toEqual(shape(off));
      expect(on.sent.length, 'the bot answered').toBeGreaterThan(0);
      // The real rider handler ran with dispatch on (it read the switch, and rider data for rider words) and not with it off.
      expect(on.reads).toContain('platform_settings');
      if (/^(on duty|1234)$/i.test(text)) {
        expect(on.reads.some(t => t === 'business_staff' || t === 'delivery_jobs')).toBe(true);
        expect(off.reads.some(t => t === 'business_staff' || t === 'delivery_jobs')).toBe(false);
      }
    });
  }
});
