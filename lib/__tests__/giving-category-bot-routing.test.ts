/**
 * Giving-category link routing in the real BotService (Owner request 2026-11-18).
 *
 * The prefill "{BOT_CODE}:giving:{ref}" from /m/{business}/giving/{category} must:
 *  1. open giving in that category, so the donor only enters the amount;
 *  2. fall back to the business's giving menu for a deleted, inactive or unknown
 *     category;
 *  3. never select another business's category (cross-business safety);
 *  4. reach a hidden business (#1083), work on a dedicated number, and switch
 *     a donor who is mid-way through another giving amount.
 *
 * Real BotService, real bot-code detection, real payment flow and executor;
 * external boundaries mocked; filter-aware in-memory Supabase (pattern of
 * custom-flow-botservice-routing.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createTestSupabase } from './helpers/mock-supabase';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import type { CapabilityId } from '@/lib/capabilities/types';
import { parseSmartIntentHybrid } from '@/lib/bot/smart-intent';
import { getCustomerHistory } from '@/lib/bot/customer-intelligence';

vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(), getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true), getDialingCodeMap: vi.fn().mockReturnValue({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 10 }) }));
vi.mock('@/lib/platformSettings', () => ({ getPlatformSettingsSync: vi.fn(() => ({})), loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 30, abuse_cooldown_soft_minutes: 5, abuse_cooldown_hard_minutes: 30, conversation_limits: { free: 200, growth: 1000, business: 5000 } }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/bot/translate', () => ({ translateBotResponse: vi.fn(async (t: string) => t), detectLanguage: vi.fn(async () => 'en'), getLanguageName: vi.fn(() => 'English') }));
vi.mock('@/lib/bot/handlers/global-queries', () => ({ handleGlobalQuery: vi.fn(async (opts: { session: unknown }) => ({ handled: false, session: opts.session })), isOrdersQuery: vi.fn(() => false) }));
vi.mock('@/lib/bot/handlers/escape-hatches', () => ({ HOME_PATTERN: /^(home|directory|search)$/i, handleEscapeHatch: vi.fn().mockResolvedValue({ handled: false }) }));
vi.mock('@/lib/bot/keyword-service', () => ({ loadBotCustomConfig: vi.fn().mockResolvedValue({ welcome_buttons: [], quick_replies: [], default_reply: null }), matchQuickReply: vi.fn(() => null), loadUnifiedKeywords: vi.fn().mockResolvedValue([]), matchUnifiedKeyword: vi.fn(() => null) }));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(), CircuitBreakerOpenError: class extends Error {} }));
// A returning donor: without the giving-link guard the "Give again?" rebook prompt would take over.
vi.mock('@/lib/bot/customer-intelligence', () => ({
  getCustomerHistory: vi.fn().mockResolvedValue({ isReturning: true, totalVisits: 3, ltvTier: 'regular', lastServiceId: 'svc-offering', lastServiceName: 'Offering', lastFlowType: 'payment', favoriteServiceId: null, favoriteServiceName: null }),
  buildReturnGreeting: vi.fn().mockReturnValue(null),
}));
vi.mock('@/lib/capabilities/service', () => ({
  getConfiguredCapabilities: vi.fn().mockResolvedValue({ ok: true, rows: [
    { capability: 'giving', is_enabled: true, sort_order: 0 },
    { capability: 'chat', is_enabled: true, sort_order: 1 },
  ] }),
  getCapabilityCustomLabels: vi.fn().mockResolvedValue({}),
  getEnabledCapabilities: vi.fn().mockResolvedValue([]),
  hasCapability: vi.fn().mockResolvedValue(false),
  setCapabilities: vi.fn().mockResolvedValue(undefined),
  getCapabilityConfig: vi.fn().mockResolvedValue(null),
  initCapabilities: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/bot/smart-intent', () => ({
  parseSmartIntent: vi.fn().mockResolvedValue(null),
  parseSmartIntentHybrid: vi.fn().mockResolvedValue({ understood: false, broadIntent: null, serviceKeywords: [], date: null, specificTime: null, timePreference: null, quantity: null, amount: null, variantKeywords: [] }),
  matchServiceFromKeywords: vi.fn().mockResolvedValue(null),
  matchProductsFromKeywords: vi.fn().mockResolvedValue([]),
  buildAcknowledgment: vi.fn().mockReturnValue(null),
  extractEntitiesOnly: vi.fn().mockReturnValue({}),
}));
vi.mock('@/lib/channels/send-guard', () => ({ assertMessagingAllowed: vi.fn().mockResolvedValue(undefined) }));

const { BotService } = await import('@/lib/bot/bot.service');
const { MetaCloudSender } = await import('@/lib/channels/message-sender');

type Row = Record<string, any>;

class Query {
  private filters: Array<(row: Row) => boolean> = [];
  private orderBy: string | null = null;
  private mode: 'single' | null = null;
  constructor(private db: Record<string, Row[]>, private table: string, private op: 'select' | 'insert' | 'update' | 'delete', private rows: Row[] = [], private patch: Row = {}) {}
  select(): this { return this; }
  eq(c: string, v: unknown): this { this.filters.push(r => r[c] === v); return this; }
  neq(c: string, v: unknown): this { this.filters.push(r => r[c] !== v); return this; }
  ilike(c: string, v: unknown): this { this.filters.push(r => String(r[c] ?? '').toLowerCase() === String(v).toLowerCase()); return this; }
  is(c: string, v: unknown): this { this.filters.push(r => (v === null ? r[c] == null : r[c] === v)); return this; }
  in(c: string, v: unknown[]): this { this.filters.push(r => v.includes(r[c])); return this; }
  lt(c: string, v: any): this { this.filters.push(r => r[c] < v); return this; }
  gt(c: string, v: any): this { this.filters.push(r => r[c] > v); return this; }
  gte(c: string, v: any): this { this.filters.push(r => r[c] >= v); return this; }
  lte(c: string, v: any): this { this.filters.push(r => r[c] <= v); return this; }
  // Bot-code detection uses .or('bot_code.ilike.x,...'); other .or() filters are not applied.
  or(expr: string): this {
    const parts = expr.split(',').map(p => p.match(/^bot_code\.ilike\.([a-z0-9-]+)$/i));
    if (parts.every(Boolean)) {
      const codes = parts.map(m => m![1].toLowerCase());
      this.filters.push(r => codes.includes(String(r.bot_code ?? '').toLowerCase()));
    }
    return this;
  }
  not(): this { return this; } contains(): this { return this; } filter(): this { return this; } match(): this { return this; }
  textSearch(): this { return this; } range(): this { return this; } returns(): this { return this; } head(): this { return this; }
  order(c: string): this { this.orderBy = c; return this; }
  limit(): this { return this; }
  single() { this.mode = 'single'; return Promise.resolve(this.run()); }
  maybeSingle() { this.mode = 'single'; return Promise.resolve(this.run()); }
  then(res: (v: any) => void, rej?: (e: unknown) => void) { try { res(this.run()); } catch (e) { rej?.(e); } }
  private run(): { data: any; error: null; count?: number } {
    const table = (this.db[this.table] ??= []);
    if (this.op === 'insert') {
      const ins = this.rows.map((r, i) => ({ id: r.id ?? `${this.table}-${table.length + i + 1}`, version: 0, ...r }));
      table.push(...ins);
      return { data: this.mode === 'single' ? { ...ins[0] } : ins, error: null };
    }
    const hit = table.filter(r => this.filters.every(f => f(r)));
    if (this.op === 'update') { hit.forEach(r => Object.assign(r, this.patch)); return { data: hit.map(r => ({ id: r.id })), error: null }; }
    if (this.op === 'delete') { this.db[this.table] = table.filter(r => !hit.includes(r)); return { data: null, error: null }; }
    const sorted = this.orderBy ? [...hit].sort((a, b) => (a[this.orderBy!] > b[this.orderBy!] ? 1 : -1)) : hit;
    if (this.mode === 'single') return { data: sorted[0] ? { ...sorted[0] } : null, error: null };
    return { data: sorted.map(r => ({ ...r })), error: null, count: sorted.length };
  }
}

const PHONE = '2348012345678';
const FUTURE = new Date(Date.now() + 3600000).toISOString();
const TITHE = '3f2a9c1d-1b2c-4d3e-8f40-000000000001';
const BUILDING = '5c7d1e2f-1b2c-4d3e-8f40-000000000002';
const OLD_FUND = 'aa11bb22-1b2c-4d3e-8f40-000000000003'; // deleted
const PAUSED = 'cc33dd44-1b2c-4d3e-8f40-000000000004'; // inactive
const OTHER_CAT = 'ee55ff66-1b2c-4d3e-8f40-000000000005'; // belongs to biz-other

function biz(id: string, name: string, code: string, extra: Row = {}): Row {
  return { id, name, slug: code.toLowerCase(), category: 'church', flow_type: 'payment', subscription_tier: 'business', trial_ends_at: null,
    feature_trial_ends_at: null, bot_code: code, status: 'active', messaging_suspended: false, country_code: 'NG', metadata: {},
    is_whitelabel: false, payment_gateway: 'paystack', operating_hours: null, discovery_enabled: true, ...extra };
}
function giving(id: string, businessId: string, name: string, extra: Row = {}): Row {
  return { id, business_id: businessId, name, service_type: 'giving', is_active: true, deleted_at: null, price: 0, price_is_variable: true,
    billing_type: 'one_time', recurring_interval: null, sort_order: 0, ...extra };
}

function setup(opts: { session?: Row | null; boundBusinessId?: string; friendly?: 'shared' | 'dedicated'; rejectBinding?: boolean; noCode?: boolean; whatsAppConfig?: Row } = {}) {
  const db: Record<string, Row[]> = {
    businesses: [
      biz('biz-grace', 'Grace Chapel', 'GRACE', { discovery_enabled: false }), // hidden from the directory (#1083)
      biz('biz-other', 'Other Mosque', 'OTHER'),
    ],
    services: [
      giving(TITHE, 'biz-grace', 'Tithe'),
      giving(BUILDING, 'biz-grace', 'Building Fund', { sort_order: 1 }),
      giving(OLD_FUND, 'biz-grace', 'Old Fund', { is_active: false, deleted_at: '2026-11-01T00:00:00Z' }),
      giving(PAUSED, 'biz-grace', 'Paused Fund', { is_active: false }),
      giving(OTHER_CAT, 'biz-other', 'Zakat'),
    ],
    whatsapp_channels: [
      { id: 'chan-shared', phone_number_id: 'pnid-shared', channel_type: 'shared', country_code: 'NG', business_id: null, is_active: true },
      { id: 'chan-ded', phone_number_id: 'pnid-ded', channel_type: 'dedicated', country_code: 'NG', business_id: 'biz-grace', is_active: true },
    ],
    // A saved language, so the first-contact language picker does not interrupt.
    customer_profiles: [
      { business_id: 'biz-grace', phone: `+${PHONE}`, preferred_language: 'en' },
      { business_id: 'biz-other', phone: `+${PHONE}`, preferred_language: 'en' },
    ],
    bot_sessions: opts.session ? [opts.session] : [],
  };
  const targetBusinessId = opts.noCode ? '550e8400-e29b-41d4-a716-446655440000' : 'biz-grace';
  if (opts.noCode) {
    Object.assign(db.businesses[0], { id: targetBusinessId, bot_code: null });
    db.whatsapp_channels.find(r => r.id === 'chan-ded')!.business_id = targetBusinessId;
    for (const row of [...db.customer_profiles, ...db.services]) if (row.business_id === 'biz-grace') row.business_id = targetBusinessId;
  }
  if (opts.friendly) {
    Object.assign(db.businesses[0], { wa_method: opts.friendly, assigned_channel_id: opts.friendly === 'shared' ? 'chan-shared' : 'chan-ded' });
    Object.assign(db.businesses[1], { wa_method: 'shared', assigned_channel_id: 'chan-shared' });
  }
  let bindingVersion = opts.session || opts.boundBusinessId ? 1 : 0;
  let boundId: string | null = opts.session?.id ?? null;
  const sessionsById = () => Object.fromEntries(db.bot_sessions.map(s => [s.id, s]));
  const supabase = {
    from: (t: string) => ({
      select: () => new Query(db, t, 'select'),
      insert: (r: Row | Row[]) => new Query(db, t, 'insert', Array.isArray(r) ? r : [r]),
      upsert: (r: Row | Row[]) => new Query(db, t, 'insert', Array.isArray(r) ? r : [r]),
      update: (p: Row) => new Query(db, t, 'update', [], p),
      delete: () => new Query(db, t, 'delete'),
    }),
    rpc: vi.fn(async (fn: string, args: any) => {
      if (fn === 'get_shared_conversation') {
        const s = db.bot_sessions.find(r => r.is_active && r.whatsapp_number === PHONE) ?? null;
        const bound = opts.friendly ? db.bot_sessions.find(r => r.id === boundId) : s;
        return { data: { version: opts.friendly ? bindingVersion : 0, business_id: bound?.business_id ?? opts.boundBusinessId ?? null, session: bound ? structuredClone(bound) : null }, error: null };
      }
      if (fn === 'get_bot_context' && opts.friendly) {
        const s = db.bot_sessions.find(r => r.is_active && r.whatsapp_number === PHONE && r.business_id === args.p_business_id);
        return { data: { has_session: !!s, session: s ? structuredClone(s) : null, business: db.businesses.find(r => r.id === args.p_business_id), capabilities: [], capability_overrides: [] }, error: null };
      }
      if (fn === 'select_shared_conversation') {
        if (!opts.friendly) return { data: { ok: true }, error: null };
        if (opts.rejectBinding || args.p_expected_version !== bindingVersion) return { data: false, error: null };
        boundId = args.p_session_id;
        bindingVersion += 1;
        return { data: true, error: null };
      }
      if (fn === 'deactivate_session_atomic') {
        const s = sessionsById()[args.p_session_id];
        if (s) s.is_active = false;
        return { data: null, error: null };
      }
      if (fn === 'update_session_cas') {
        const s = sessionsById()[args.p_session_id];
        if (opts.friendly && s?.version !== args.p_expected_version) return { data: { success: false }, error: null };
        if (s) Object.assign(s, { current_step: args.p_current_step, session_data: structuredClone(args.p_session_data), version: (s.version ?? 0) + 1 });
        return { data: { success: true, version: (s?.version ?? 1) }, error: null };
      }
      return { data: null, error: null };
    }),
  };
  const cloud = {
    sendText: vi.fn().mockResolvedValue({ messages: [{ id: 'm1' }] }),
    sendButtons: vi.fn().mockResolvedValue({ messages: [{ id: 'm2' }] }),
    sendList: vi.fn().mockResolvedValue({ messages: [{ id: 'm3' }] }),
    sendTemplate: vi.fn(), sendImage: vi.fn(), sendDocument: vi.fn(), sendAudio: vi.fn(), sendFlow: vi.fn(),
    sendReaction: vi.fn(), sendLocation: vi.fn(), sendProduct: vi.fn(), sendProductList: vi.fn(),
  };
  const sender = new MetaCloudSender(cloud as any, createTestSupabase());
  const standalone = {
    parseNaturalBooking: vi.fn().mockResolvedValue(null), detectLanguage: vi.fn().mockResolvedValue(null),
    loadWhatsAppConfigBundle: vi.fn().mockResolvedValue({ templates: { greeting: 'Welcome! How can I help you today?', confirmation: '', reminder: '', orderConfirmation: '', paymentReceipt: '', orderStatus: '' },
      alias: null, welcome_buttons: [], quick_replies: [], default_reply: null, auto_reply_enabled: false, business_hours: null, away_message: null, instant_reply_enabled: false, instant_reply_message: null, ...opts.whatsAppConfig }),
    checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true, plan: 'business', monthlyBookings: 0, monthlyLimit: 999, isWhitelabel: false }),
    fillTemplate: vi.fn((t: string) => t),
    checkTierLimits: vi.fn().mockResolvedValue({ allowed: true, plan: 'business', monthlyBookings: 0, monthlyLimit: 999, isWhitelabel: false }),
  };
  const intelligence = {
    isTimedOut: vi.fn().mockReturnValue({ timedOut: false }), containsProfanity: vi.fn().mockReturnValue(false),
    recordProfanity: vi.fn().mockReturnValue({ timeout: false, warn: false }), recordGibberish: vi.fn().mockReturnValue({ timeout: false, warn: false }),
    detectBookingIntent: vi.fn().mockReturnValue(null), getPersonaGreeting: vi.fn().mockReturnValue(null),
  };
  const bot = new BotService(supabase as any, sender, standalone as any, intelligence as any, undefined, opts.friendly ? { id: opts.friendly === 'shared' ? 'chan-shared' : 'chan-ded', channel_type: opts.friendly, business_id: opts.friendly === 'dedicated' ? targetBusinessId : null } : null);
  const texts = () => cloud.sendText.mock.calls.map((c: any[]) => String(c[0]?.text ?? ''));
  const lists = () => cloud.sendList.mock.calls.map((c: any[]) => c[0]);
  const buttons = () => cloud.sendButtons.mock.calls.map((c: any[]) => String(c[0]?.body ?? c[0]?.bodyText ?? ''));
  const activeSession = () => db.bot_sessions.find(s => s.is_active && s.whatsapp_number === PHONE);
  return { bot, db, sender, texts, lists, buttons, activeSession, supabase };
}

const amountPrompt = (name: string) => `How much would you like to give towards *${name}*?`;
const givingMenuShown = (f: ReturnType<typeof setup>) =>
  f.lists().some(l => JSON.stringify(l).includes('Tithe') && JSON.stringify(l).includes('Building Fund'));

describe('Giving-category link routing (BotService)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('valid category (shared number, hidden business): opens giving in that category and asks only for the amount', async () => {
    const f = setup();
    await f.bot.handleMessage(PHONE, 'GRACE:giving:3f2a9c1d', 'text', 'pnid-shared');

    expect(f.sender.boundBusinessId).toBe('biz-grace');
    expect(f.texts().some(t => t.includes(amountPrompt('Tithe')))).toBe(true);
    const s = f.activeSession()!;
    expect(s.business_id).toBe('biz-grace');
    expect(s.current_step).toBe('enter_amount');
    expect(s.session_data.active_capability).toBe('giving');
    expect(s.session_data.service_id).toBe(TITHE);
    // Not the giving menu, and not the returning-donor "Give again?" prompt.
    expect(givingMenuShown(f)).toBe(false);
    expect(f.buttons().some(b => b.includes('Give again'))).toBe(false);
  });

  it('upper-case ref and bot code still match', async () => {
    const f = setup();
    await f.bot.handleMessage(PHONE, 'grace:GIVING:5C7D1E2F', 'text', 'pnid-shared');
    expect(f.texts().some(t => t.includes(amountPrompt('Building Fund')))).toBe(true);
  });

  it.each([
    ['deleted', 'aa11bb22', 'Old Fund'],
    ['inactive', 'cc33dd44', 'Paused Fund'],
    ['unknown', 'deadbeef', ''],
  ])('%s category: falls back to the giving menu', async (_label, ref, name) => {
    const f = setup();
    await f.bot.handleMessage(PHONE, `GRACE:giving:${ref}`, 'text', 'pnid-shared');

    expect(f.sender.boundBusinessId).toBe('biz-grace');
    expect(givingMenuShown(f)).toBe(true);
    expect(f.texts().some(t => t.includes('How much would you like to give'))).toBe(false);
    if (name) expect(JSON.stringify(f.lists())).not.toContain(name);
    const s = f.activeSession()!;
    expect(s.current_step).toBe('select_category');
    expect(s.session_data.active_capability).toBe('giving');
    expect(s.session_data.service_id).toBeUndefined();
  });

  it('another business\'s category ref: stays with the code\'s business and never selects the other category', async () => {
    const f = setup();
    // OTHER_CAT belongs to biz-other; the code is GRACE.
    await f.bot.handleMessage(PHONE, 'GRACE:giving:ee55ff66', 'text', 'pnid-shared');

    expect(f.sender.boundBusinessId).toBe('biz-grace');
    expect(givingMenuShown(f)).toBe(true);
    expect(JSON.stringify(f.lists())).not.toContain('Zakat');
    expect(f.texts().some(t => t.includes('Zakat'))).toBe(false);
    expect(f.activeSession()!.session_data.service_id).toBeUndefined();
  });

  it('dedicated number: a code that is not this business\'s own code never preselects a category', async () => {
    const f = setup();
    // Sent to Grace's dedicated number with the other business's code and category.
    await f.bot.handleMessage(PHONE, 'OTHER:giving:ee55ff66', 'text', 'pnid-ded', 'biz-grace');

    expect(f.sender.boundBusinessId).toBe('biz-grace');
    expect(f.texts().some(t => t.includes('Zakat') || t.includes('How much would you like to give'))).toBe(false);
    expect(f.activeSession()!.session_data.service_id).toBeUndefined();
  });

  it('dedicated number: the business\'s own link preselects the category', async () => {
    const f = setup();
    await f.bot.handleMessage(PHONE, 'GRACE:giving:3f2a9c1d', 'text', 'pnid-ded', 'biz-grace');

    expect(f.texts().some(t => t.includes(amountPrompt('Tithe')))).toBe(true);
    expect(f.activeSession()!.session_data.service_id).toBe(TITHE);
  });

  it('mid-way through another amount: the scanned link restarts into the new category', async () => {
    const f = setup({ session: {
      id: 'sess-old', whatsapp_number: PHONE, user_id: null, business_id: 'biz-grace', current_step: 'enter_amount',
      session_data: { business_id: 'biz-grace', active_capability: 'giving', capabilities: ['giving', 'chat'], service_id: TITHE, service_name: 'Tithe' },
      is_active: true, expires_at: FUTURE, version: 0,
    } });
    await f.bot.handleMessage(PHONE, 'GRACE:giving:5c7d1e2f', 'text', 'pnid-shared');

    // The old session is closed (and then cleaned up as inactive).
    expect(f.db.bot_sessions.find(s => s.id === 'sess-old')?.is_active ?? false).toBe(false);
    expect(f.texts().some(t => t.includes(amountPrompt('Building Fund')))).toBe(true);
    expect(f.texts().some(t => t.toLowerCase().includes('valid amount'))).toBe(false);
    expect(f.activeSession()!.session_data.service_id).toBe(BUILDING);
  });
});

describe('authenticated friendly giving entry', () => {
  const message = "Hi! I'd like to give to Grace Chapel. Tap Send to continue. (Ref: GRACE:giving:3f2a9c1d)";
  it.each(['shared', 'dedicated'] as const)('opens the requested category on %s', async friendly => {
    const f = setup({ friendly });
    await f.bot.handleMessage(PHONE, message, 'text', friendly === 'shared' ? 'pnid-shared' : 'pnid-ded', friendly === 'dedicated' ? 'biz-grace' : undefined, undefined, 'wamid.friendly');
    expect(f.activeSession()?.business_id).toBe('biz-grace');
    expect(f.activeSession()?.session_data.service_id).toBe(TITHE);
    expect(f.activeSession()?.current_step).toBe('enter_amount');
    expect(f.texts().some(t => t.includes(amountPrompt('Tithe')))).toBe(true);
  });
  it('refuses a wrong dedicated tenant', async () => {
    const f = setup({ friendly: 'dedicated' });
    await f.bot.handleMessage(PHONE, message.replace('GRACE:', 'OTHER:'), 'text', 'pnid-ded', 'biz-grace', undefined, 'wamid.wrong');
    expect(f.activeSession()).toBeUndefined();
  });
  it('does not create a session on invalid or non-text entry', async () => {
    for (const [input, type] of [[message + ' thanks', 'text'], [message, 'button']]) {
      const f = setup({ friendly: 'shared' });
      await f.bot.handleMessage(PHONE, input, type, 'pnid-shared', undefined, undefined, 'wamid.invalid');
      expect(f.activeSession()).toBeUndefined();
      expect(f.texts().some(t => t.includes('How much would you like to give'))).toBe(false);
    }
  });
  it.each(['aa11bb22', 'cc33dd44', 'deadbeef'])('opens the giving menu safely when the referenced category is unavailable (%s)', async ref => {
    const f = setup({ friendly: 'shared' });
    await f.bot.handleMessage(PHONE, message.replace('3f2a9c1d', ref), 'text', 'pnid-shared', undefined, undefined, 'wamid.stale');
    expect(f.activeSession()?.business_id).toBe('biz-grace');
    expect(f.activeSession()?.current_step).toBe('select_category');
    expect(f.activeSession()?.session_data.service_id).toBeUndefined();
    expect(f.texts().some(t => t.includes('That giving category is unavailable'))).toBe(true);
    expect(givingMenuShown(f)).toBe(true);
    expect(f.texts().some(t => t.includes('How much would you like to give'))).toBe(false);
  });
  it('does not progress the amount flow when the shared binding claim loses', async () => {
    const f = setup({ friendly: 'shared', rejectBinding: true });
    await f.bot.handleMessage(PHONE, message, 'text', 'pnid-shared', undefined, undefined, 'wamid.race');
    expect(f.texts().some(t => t.includes('How much would you like to give'))).toBe(false);
    expect(f.activeSession()?.session_data?.service_id).toBeUndefined();
    expect(f.activeSession()?.current_step).toBe('select_capability');
  });
});

describe('friendly action dispatch through the existing flow executor', () => {
  const actions = [
    ['scheduling', 'book a service with', 'select_location'], ['ordering', 'place an order with', 'browse_catalog'],
    ['payment', 'make a payment to', 'select_category'], ['ticketing', 'buy tickets from', 'select_event'],
    ['crowdfunding', 'support a fundraiser at', 'select_campaign'], ['queue', 'join the queue at', 'queue_start'],
    ['waitlist', 'join the waitlist at', 'waitlist_join'], ['giving', 'give to', 'select_category'], ['chat', 'chat with', 'chat_start'],
  ] as const;
  it.each(actions)('dispatches %s directly on shared and dedicated numbers', async (capability, phrase, step) => {
    for (const friendly of ['shared', 'dedicated'] as const) {
      vi.clearAllMocks();
      vi.mocked(getConfiguredCapabilities).mockResolvedValueOnce({ ok: true, rows: [{ capability, is_enabled: true, sort_order: 0 }, { capability: 'ordering', is_enabled: true, sort_order: 1 }] } as never);
      const f = setup({ friendly });
      const entry = `Hi! I'd like to ${phrase} Grace Chapel. Tap Send to continue. (Ref: GRACE:${capability})`;
      const executed = vi.spyOn((f.bot as any).flowExecutor, 'execute').mockResolvedValue(undefined);
      await f.bot.handleMessage(PHONE, entry, 'text', friendly === 'shared' ? 'pnid-shared' : 'pnid-ded', friendly === 'dedicated' ? 'biz-grace' : undefined, undefined, 'wamid.action');
      expect(executed).toHaveBeenCalledWith(PHONE, '', expect.objectContaining({ current_step: step, business_id: 'biz-grace', session_data: expect.objectContaining({ active_capability: capability, biz_resolution: 'fuzzy' }) }), expect.objectContaining({ id: 'biz-grace' }), undefined, undefined, undefined);
      expect(parseSmartIntentHybrid).not.toHaveBeenCalled();
      expect(f.activeSession()?.current_step).toBe(step);
      expect(f.db.orders ?? []).toHaveLength(0);
      expect(f.db.payments ?? []).toHaveLength(0);
    }
  });
  it.each([
    ['GRACE:ordering', false],
    ["Hi! I'd like to place an order with Grace Chapel. Tap Send to continue. (Ref: GRACE:ordering)", false],
    ['GRACE:ordering', true],
    ["Hi! I'd like to place an order with Grace Chapel. Tap Send to continue. (Ref: GRACE:ordering)", true],
  ] as const)('opens the actual ordering catalog for %s (returning: %s) despite misleading canonical inference', async (entry, returning) => {
    vi.mocked(getConfiguredCapabilities).mockResolvedValueOnce({ ok: true, rows: [
      { capability: 'ordering', is_enabled: true, sort_order: 0 },
      { capability: 'table_reservation', is_enabled: true, sort_order: 1 },
    ] } as never);
    if (!returning) vi.mocked(getCustomerHistory).mockResolvedValueOnce({ isReturning: false, totalVisits: 0, ltvTier: 'new' } as never);
    const f = setup({ friendly: 'shared' });
    Object.assign(f.db.businesses[0], { category: 'restaurant', flow_type: 'table_reservation' });
    f.db.products = [{ id: 'food-1', business_id: 'biz-grace', name: 'Jollof rice', price: 2500, is_active: true, deleted_at: null, track_inventory: false, has_variants: false, stock_quantity: null }];
    const canonical = await import('@/lib/bot/canonical-understanding');
    const misleading = vi.spyOn(canonical, 'understandCanonicalMessage').mockResolvedValue({
      broadIntent: 'booking', semanticFamily: 'table_reservation', requestedAction: 'create_new', confidence: 1,
      language: 'en', entities: { serviceKeywords: [], date: null, specificTime: null, timePreference: null, quantity: null, amount: null, variantKeywords: [] },
      source: 'regex', languageEntitlement: { allowedLanguages: ['en'], llmAllowed: false, translationAllowed: false }, languageBlocked: false,
    });
    try {
      await f.bot.handleMessage(PHONE, entry, 'text', 'pnid-shared', undefined, undefined, 'wamid.explicit-order');
      expect(f.activeSession()).toMatchObject({ business_id: 'biz-grace', current_step: 'browse_catalog', session_data: { active_capability: 'ordering' } });
      expect(f.lists().some(l => JSON.stringify(l).includes('Jollof rice'))).toBe(true);
      expect(f.activeSession()?.session_data._quick_rebook_sent).toBeUndefined();
      expect(misleading).not.toHaveBeenCalled();
    } finally {
      misleading.mockRestore();
    }
  });
  it('does not bind a business from an inexact legacy action link', async () => {
    const f = setup({ friendly: 'shared' });
    await f.bot.handleMessage(PHONE, 'GRAC:ordering', 'text', 'pnid-shared', undefined, undefined, 'wamid.inexact-order');
    expect(f.db.bot_sessions.filter(s => s.business_id != null)).toHaveLength(0);
    expect(f.activeSession()?.session_data.active_capability).toBeUndefined();
  });
  it.each([
    'GRACE:ordering',
    "Hi! I'd like to place an order with Grace Chapel. Tap Send to continue. (Ref: GRACE:ordering)",
  ])('routes a disabled action to the known merchant menu: %s', async entry => {
    vi.mocked(getConfiguredCapabilities).mockResolvedValueOnce({ ok: true, rows: [{ capability: 'giving' as CapabilityId, is_enabled: true, sort_order: 0 }] } as never);
    const f = setup({ friendly: 'shared' });
    const executed = vi.spyOn((f.bot as any).flowExecutor, 'execute').mockResolvedValue(undefined);
    await f.bot.handleMessage(PHONE, entry, 'text', 'pnid-shared', undefined, undefined, 'wamid.disabled');
    expect(executed).toHaveBeenCalledWith(PHONE, '', expect.objectContaining({ current_step: 'select_capability', business_id: 'biz-grace', session_data: expect.objectContaining({ _force_capability_menu: true }) }), expect.objectContaining({ id: 'biz-grace' }), undefined, undefined, undefined);
    expect(f.activeSession()).toMatchObject({ current_step: 'select_capability', business_id: 'biz-grace' });
    expect(f.activeSession()?.session_data.active_capability).toBeUndefined();
    expect(f.buttons().some(body => body.includes('Give again?'))).toBe(false);
  });
  it('preserves a private account-number draft even on an otherwise idle menu', async () => {
    const session = { id: 'active-dva', business_id: 'biz-grace', whatsapp_number: PHONE, is_active: true, expires_at: FUTURE, version: 1,
      current_step: 'select_capability', session_data: { _inbound_channel_id: 'chan-shared', _titan_dva: 'opaque-draft' } };
    const f = setup({ friendly: 'shared', session });
    const executed = vi.spyOn((f.bot as any).flowExecutor, 'execute');
    await f.bot.handleMessage(PHONE, "Hi! I'd like to place an order with Grace Chapel. Tap Send to continue. (Ref: GRACE:ordering)", 'text', 'pnid-shared', undefined, undefined, 'wamid.active-dva');
    expect(executed).not.toHaveBeenCalled();
    expect(f.activeSession()).toEqual(session);
    expect(f.texts().some(t => t.includes('finish your current conversation'))).toBe(true);
  });
  it.each(['chat_handoff', 'enter_amount', 'collect_name'])('preserves an active %s step', async step => {
    const session = { id: 'active', business_id: 'biz-grace', whatsapp_number: PHONE, is_active: true, expires_at: FUTURE, version: 1,
      current_step: step, session_data: { _inbound_channel_id: 'chan-shared', active_capability: 'giving', kept: true } };
    const f = setup({ friendly: 'shared', session });
    const executed = vi.spyOn((f.bot as any).flowExecutor, 'execute');
    await f.bot.handleMessage(PHONE, "Hi! I'd like to place an order with Grace Chapel. Tap Send to continue. (Ref: GRACE:ordering)", 'text', 'pnid-shared', undefined, undefined, 'wamid.active');
    expect(executed).not.toHaveBeenCalled();
    expect(f.activeSession()).toEqual(session);
  });
});

describe('friendly explicit session selection', () => {
  const entry = "Hi! I'd like to give to Grace Chapel. Tap Send to continue. (Ref: GRACE:giving:3f2a9c1d)";
  it.each(['biz-grace', 'biz-other'])('opens the exact target from an idle %s menu', async business => {
    const session = { id: 'existing-menu', business_id: business, whatsapp_number: PHONE, is_active: true, expires_at: FUTURE, version: 1, current_step: 'select_capability', session_data: { _inbound_channel_id: 'chan-shared' } };
    const f = setup({ friendly: 'shared', session });
    await f.bot.handleMessage(PHONE, entry, 'text', 'pnid-shared', undefined, undefined, 'wamid.menu');
    expect(f.db.bot_sessions.find(s => s.business_id === 'biz-grace')?.current_step).toBe('enter_amount');
    expect(f.texts().some(t => t.includes(amountPrompt('Tithe')))).toBe(true);
  });
  it('preserves the bound shop\'s active custom flow when the ordinary session has expired', async () => {
    const f = setup({ friendly: 'shared', boundBusinessId: 'biz-other' });
    const custom = { id: 'custom-active', business_id: 'biz-other', whatsapp_number: PHONE, is_active: true, current_node_id: 'collect_answer' };
    f.db.custom_flow_sessions = [{ ...custom }];
    const executed = vi.spyOn((f.bot as any).flowExecutor, 'execute');
    await f.bot.handleMessage(PHONE, entry, 'text', 'pnid-shared', undefined, undefined, 'wamid.boundcustom');
    expect(f.db.bot_sessions).toEqual([]);
    expect(f.db.custom_flow_sessions).toEqual([custom]);
    expect(f.supabase.rpc).not.toHaveBeenCalledWith('select_shared_conversation', expect.anything());
    expect(f.supabase.rpc).not.toHaveBeenCalledWith('update_session_cas', expect.anything());
    expect(executed).not.toHaveBeenCalled();
    expect(f.texts()).toEqual([expect.stringContaining('Please finish your current conversation')]);
  });
  it('accepts the reserved UUID only for the identical admitted dedicated shop', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const message = `Hi! I'd like to give to Grace Chapel. Tap Send to continue. (Ref: @dedicated:${id}:giving)`;
    const accepted = setup({ friendly: 'dedicated', noCode: true });
    await accepted.bot.handleMessage(PHONE, message, 'text', 'pnid-ded', id, undefined, 'wamid.uuid');
    expect(accepted.activeSession()?.business_id).toBe(id);
    expect(accepted.activeSession()?.session_data.active_capability).toBe('giving');
    const wrong = setup({ friendly: 'dedicated', noCode: true });
    await wrong.bot.handleMessage(PHONE, message.replace(id, '770e8400-e29b-41d4-a716-446655440099'), 'text', 'pnid-ded', id, undefined, 'wamid.wronguuid');
    expect(wrong.activeSession()).toBeUndefined();
    const shared = setup({ friendly: 'shared', noCode: true });
    await shared.bot.handleMessage(PHONE, message, 'text', 'pnid-shared', undefined, undefined, 'wamid.shareduuid');
    expect(shared.activeSession()).toBeUndefined();
  });
});

describe('friendly generic entry preserves existing merchant greeting behavior', () => {
  beforeEach(()=>vi.clearAllMocks());
  const generic = "Hi! I'd like to connect with Grace Chapel. Tap Send to continue. (Ref: GRACE)";
  const direct = "Hi! I'd like to give to Grace Chapel. Tap Send to continue. (Ref: GRACE:giving)";
  const allDays = Object.fromEntries(['sunday','monday','tuesday','wednesday','thursday','friday','saturday'].map(day => [day,{open:'00:00',close:'24:00',enabled:true}]));
  const openConfig = { auto_reply_enabled: true, business_hours: { ...allDays, timezone:'UTC' }, instant_reply_enabled: true, instant_reply_message: 'Instant acknowledgment', away_message: 'Away acknowledgment' };
  const closedConfig = { ...openConfig, business_hours: { timezone:'UTC' } };
  const configCapabilities = () => vi.mocked(getConfiguredCapabilities).mockResolvedValueOnce({ok:true,rows:[{capability:'giving',is_enabled:true,sort_order:0},{capability:'auto_reply',is_enabled:true,sort_order:1}]} as never);
  const newCustomer = () => vi.mocked(getCustomerHistory).mockResolvedValueOnce({isReturning:false,totalVisits:0} as never);
  it.each([['instant',openConfig,'Instant acknowledgment'],['away',closedConfig,'Away acknowledgment']] as const)('sends %s reply once for a new authenticated generic link', async (_label,whatsAppConfig,notice) => {
    configCapabilities();
    newCustomer();
    const f = setup({friendly:'shared',whatsAppConfig});
    await f.bot.handleMessage(PHONE,generic,'text','pnid-shared',undefined,undefined,'wamid.generic');
    expect(f.texts().filter(t=>t===notice)).toHaveLength(1);
    expect(f.activeSession()?.business_id).toBe('biz-grace');
    expect(parseSmartIntentHybrid).not.toHaveBeenCalled();
    // A second generic link while the customer stays at the idle menu does not
    // send the first-contact acknowledgement again.
    configCapabilities();
    newCustomer();
    await f.bot.handleMessage(PHONE,generic,'text','pnid-shared',undefined,undefined,'wamid.generic.repeat');
    expect(f.texts().filter(t=>t===notice)).toHaveLength(1);
  });
  it('does not send auto reply if the new shared binding loses', async () => {
    configCapabilities();
    const f=setup({friendly:'shared',whatsAppConfig:openConfig,rejectBinding:true});
    await f.bot.handleMessage(PHONE,generic,'text','pnid-shared',undefined,undefined,'wamid.lost');
    expect(f.texts()).not.toContain('Instant acknowledgment');
  });
  it('restores the returning customer suggestion for a generic link', async () => {
    vi.mocked(getCustomerHistory).mockResolvedValueOnce({isReturning:true,totalVisits:3,ltvTier:'regular',lastServiceId:TITHE,lastServiceName:'Tithe',lastFlowType:'payment'} as never);
    const f=setup({friendly:'shared'});
    await f.bot.handleMessage(PHONE,generic,'text','pnid-shared',undefined,undefined,'wamid.returning');
    expect(f.buttons().some(body=>body.includes('Give again?') && body.includes('Tithe'))).toBe(true);
    expect(f.activeSession()?.session_data._quick_rebook_service_id).toBe(TITHE);
  });
  it('shows configured welcome buttons for a generic dedicated entry', async () => {
    configCapabilities();
    newCustomer();
    const f=setup({friendly:'dedicated',whatsAppConfig:{welcome_buttons:[{label:'Ask us',action:'chat'}]}});
    await f.bot.handleMessage(PHONE,generic,'text','pnid-ded','biz-grace',undefined,'wamid.welcome');
    expect(f.buttons()).toContain('How can I help you today?');
    expect(f.activeSession()?.business_id).toBe('biz-grace');
    expect(f.activeSession()?.current_step).toBe('select_category');
  });
  it('keeps direct-action navigation independent of generic greeting replies and repeat/welcome prompts', async () => {
    configCapabilities();
    vi.mocked(getCustomerHistory).mockResolvedValueOnce({isReturning:true,totalVisits:3,ltvTier:'regular',lastServiceId:TITHE,lastServiceName:'Tithe',lastFlowType:'payment'} as never);
    const f=setup({friendly:'shared',whatsAppConfig:{...openConfig,welcome_buttons:[{label:'Ask us',action:'chat'}]}});
    await f.bot.handleMessage(PHONE,direct,'text','pnid-shared',undefined,undefined,'wamid.direct');
    expect(f.texts()).not.toContain('Instant acknowledgment');
    expect(f.buttons().some(body=>body.includes('Give again?'))).toBe(false);
    expect(f.buttons()).not.toContain('How can I help you today?');
    expect(f.activeSession()?.current_step).toBe('select_category');
    expect(givingMenuShown(f)).toBe(true);
  });
});
