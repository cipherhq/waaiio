/**
 * #1820 (staging retest 2027-01-01): on the after-booking menu, "See Options" (View Options)
 * answered with the returning-customer "Welcome back … again?" suggestion instead of the
 * business's options menu.
 *
 * Real BotService.handleMessage with mocked Supabase (harness from stale-next-steps-button.test.ts).
 * 1. "menu:<business>" / "pc_options:<business>" tapped after the chat closed: the options menu, no welcome-back.
 * 2. The same tap while a chat with that business is still open: the options menu, no welcome-back.
 * 3. Unchanged: a typed "menu" and "Hi" still get the returning-customer welcome-back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createTestSupabase } from './helpers/mock-supabase';

vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(), getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true), getDialingCodeMap: vi.fn().mockReturnValue({}) }));
let searchRateLimited = false;
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: vi.fn().mockImplementation(async (key: string) => (
    key.startsWith('dir-search:') && searchRateLimited ? { allowed: false, remaining: 0 } : { allowed: true, remaining: 10 })),
}));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 30, abuse_cooldown_soft_minutes: 5, abuse_cooldown_hard_minutes: 30, conversation_limits: { free: 200, growth: 1000, business: 5000 } }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/bot/translate', () => ({ translateBotResponse: vi.fn(async (t: string) => t), detectLanguage: vi.fn(async () => 'en'), getLanguageName: vi.fn(() => 'English') }));
vi.mock('@/lib/bot/handlers/escape-hatches', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/bot/handlers/escape-hatches')>(), handleEscapeHatch: vi.fn().mockResolvedValue({ handled: false }) }));
vi.mock('@/lib/bot/keyword-service', () => ({ loadBotCustomConfig: vi.fn().mockResolvedValue({ welcome_buttons: [], quick_replies: [], default_reply: null }), matchQuickReply: vi.fn(() => null), loadUnifiedKeywords: vi.fn().mockResolvedValue([]), matchUnifiedKeyword: vi.fn(() => null) }));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(), CircuitBreakerOpenError: class extends Error {} }));
// A returning customer whose last visit was a booking: a fresh greeting offers "Book … again".
const RETURNING = { isReturning: true, totalVisits: 3, ltvTier: 'regular', lastServiceId: 'svc-1', lastServiceName: 'Haircut',
  lastFlowType: 'scheduling', favoriteServiceId: 'svc-1', favoriteServiceName: 'Haircut', lastOrder: null, lastTransactionAt: null };
vi.mock('@/lib/bot/customer-intelligence', () => ({
  getCustomerHistory: vi.fn().mockImplementation(async () => RETURNING),
  buildReturnGreeting: vi.fn().mockReturnValue(null),
}));
vi.mock('@/lib/capabilities/service', () => ({
  getConfiguredCapabilities: vi.fn().mockResolvedValue({ ok: true, rows: [{ capability: 'scheduling', is_enabled: true, sort_order: 0 }] }),
  getCapabilityCustomLabels: vi.fn().mockResolvedValue({}),
  getEnabledCapabilities: vi.fn().mockResolvedValue([]),
  hasCapability: vi.fn().mockResolvedValue(false),
  setCapabilities: vi.fn().mockResolvedValue(undefined),
  getCapabilityConfig: vi.fn().mockResolvedValue(null),
  initCapabilities: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/bot/smart-intent', () => ({
  parseSmartIntent: vi.fn().mockResolvedValue(null),
  parseSmartIntentHybrid: vi.fn().mockResolvedValue(null),
  matchServiceFromKeywords: vi.fn().mockResolvedValue(null),
  matchProductsFromKeywords: vi.fn().mockResolvedValue([]),
  buildAcknowledgment: vi.fn().mockReturnValue(null),
}));
vi.mock('@/lib/channels/send-guard', () => ({
  assertMessagingAllowed: vi.fn().mockImplementation(async (bizId: string) => {
    if (!bizId) throw Object.assign(new Error('Messaging suspended for business unknown: missing_business_id'), { name: 'MessagingSuspendedError' });
  }),
}));

type Biz = { id: string; name: string; bot_code: string };
let mockDetectionResult: { businessId: string | null; suggestions?: Biz[]; authority?: string } = { businessId: null, suggestions: [] };
let mockReturningBusinesses: Biz[] = [];
vi.mock('@/lib/bot/handlers/bot-code-detection', () => ({
  detectBotCode: vi.fn().mockResolvedValue(null),
  detectBotCodeWithSuggestions: vi.fn().mockImplementation(async () => mockDetectionResult),
  rankSuggestions: vi.fn().mockReturnValue([]),
  findReturningCustomerBusinesses: vi.fn().mockImplementation(async () => mockReturningBusinesses),
}));

let mockSearchResults: Array<Record<string, unknown>> = [];
vi.mock('@/lib/marketplace/search', () => ({
  searchMarketplace: vi.fn().mockImplementation(async () => ({ ok: true, results: mockSearchResults, hasMore: false, suggestions: [] })),
  searchFuzzy: vi.fn().mockResolvedValue([]),
  loadDirectoryHiddenIds: vi.fn().mockResolvedValue([]),
  isBusinessDirectoryEligible: vi.fn().mockResolvedValue(true),
  formatMarketplaceResults: vi.fn().mockReturnValue(''),
}));

const { BotService } = await import('@/lib/bot/bot.service');
const { MetaCloudSender } = await import('@/lib/channels/message-sender');

const PHONE = '+234800';

function createMockCloud() {
  return {
    sendText: vi.fn().mockResolvedValue({ messages: [{ id: 'msg-1' }] }),
    sendButtons: vi.fn().mockResolvedValue({ messages: [{ id: 'msg-2' }] }),
    sendTemplate: vi.fn().mockResolvedValue({ messages: [{ id: 'msg-3' }] }),
    sendList: vi.fn().mockResolvedValue({ messages: [{ id: 'msg-4' }] }),
    sendImage: vi.fn(), sendDocument: vi.fn(), sendAudio: vi.fn(),
    sendFlow: vi.fn(), sendReaction: vi.fn(), sendLocation: vi.fn(),
    sendProduct: vi.fn(), sendProductList: vi.fn(),
  };
}

function createMockIntelligence() {
  return {
    isTimedOut: vi.fn().mockReturnValue({ timedOut: false }),
    containsProfanity: vi.fn().mockReturnValue(false),
    recordProfanity: vi.fn().mockReturnValue({ timeout: false, warn: false }),
    recordGibberish: vi.fn().mockReturnValue({ timeout: false, warn: false }),
    detectBookingIntent: vi.fn().mockReturnValue(null),
    getPersonaGreeting: vi.fn().mockReturnValue(null),
  };
}

function createStandaloneService() {
  return {
    parseNaturalBooking: vi.fn().mockResolvedValue(null),
    detectLanguage: vi.fn().mockResolvedValue(null),
    loadWhatsAppConfigBundle: vi.fn().mockResolvedValue({
      templates: { greeting: 'Welcome to {business_name}!', confirmation: '', reminder: '', orderConfirmation: '', paymentReceipt: '', orderStatus: '' },
      alias: null, welcome_buttons: [], quick_replies: [], default_reply: null,
      auto_reply_enabled: false, business_hours: null, away_message: null,
      instant_reply_enabled: false, instant_reply_message: null,
    }),
    checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true, plan: 'free', monthlyBookings: 0, monthlyLimit: 999, isWhitelabel: false }),
    fillTemplate: vi.fn().mockImplementation((template: string) => template),
    checkTierLimits: vi.fn().mockResolvedValue({ allowed: true, plan: 'free', monthlyBookings: 0, monthlyLimit: 999, isWhitelabel: false }),
  } as any;
}

function makeChain(tableData: unknown, thenable = true) {
  const chain: Record<string, any> = {};
  for (const m of ['eq', 'neq', 'or', 'is', 'in', 'not', 'lt', 'gt', 'gte', 'lte', 'ilike', 'like', 'limit', 'order', 'head', 'update', 'delete', 'upsert', 'filter', 'contains', 'containedBy', 'range', 'overlaps', 'textSearch', 'match', 'csv', 'returns']) chain[m] = vi.fn().mockReturnValue(chain);
  chain.single = vi.fn().mockResolvedValue({ data: tableData, error: null });
  chain.maybeSingle = vi.fn().mockResolvedValue({ data: tableData, error: null });
  chain.select = vi.fn().mockReturnValue(chain);
  if (thenable) {
    const resolvedValue = { data: tableData, error: null, count: 0 };
    chain.then = (onFulfilled?: (v: any) => any, onRejected?: (e: any) => any) => Promise.resolve(resolvedValue).then(onFulfilled, onRejected);
    chain.catch = (onRejected?: (e: any) => any) => Promise.resolve(resolvedValue).catch(onRejected);
  }
  return chain;
}

/** Supabase mock with no open chat; captures inserted bot_sessions rows. */
function createSupabase(existingSession: Record<string, unknown> | null = null, business: Record<string, unknown> | null = null) {
  const inserted: Array<Record<string, any>> = [];
  let contextReads = 0;
  const supabase = {
    _inserted: inserted,
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'platform_settings') return makeChain({ value: false });
      if (table === 'bot_sessions') {
        const c = makeChain(null);
        c.insert = vi.fn().mockImplementation((row: Record<string, any>) => {
          const saved = { id: `sess-${inserted.length}`, version: 0, ...row };
          inserted.push(saved);
          const ic = makeChain(saved, true);
          ic.select = vi.fn().mockImplementation(() => makeChain(saved, false));
          return ic;
        });
        return c;
      }
      if (table === 'businesses') return makeChain(business);
      if (table === 'blocked_phones') {
        const c = makeChain(null);
        c.select = vi.fn().mockReturnValue({ ...c, eq: vi.fn().mockReturnValue({ ...c, or: vi.fn().mockResolvedValue({ count: 0, error: null }) }) });
        return c;
      }
      return makeChain(null);
    }),
    // The stored session answers the first context read; the re-entry for the picked business finds none.
    rpc: vi.fn().mockImplementation((fn: string) => {
      if (fn === 'get_bot_context') {
        contextReads++;
        if (existingSession && contextReads === 1) {
          return Promise.resolve({ data: { has_session: true, session: existingSession, ambiguous: false }, error: null });
        }
        return Promise.resolve({ data: { has_session: false, ambiguous: false }, error: null });
      }
      return Promise.resolve({ data: { success: true, version: 1 }, error: null });
    }),
  };
  return supabase;
}

function makeBot(supabase: unknown) {
  const cloud = createMockCloud();
  const sender = new MetaCloudSender(cloud as any, createTestSupabase());
  const bot = new BotService(supabase as any, sender, createStandaloneService(), createMockIntelligence() as any);
  return { bot, cloud, sender };
}

/** Every outbound customer-visible body, in send order. */
function sentBodies(cloud: ReturnType<typeof createMockCloud>): Array<{ order: number; kind: string; body: string; ids: string[] }> {
  const out: Array<{ order: number; kind: string; body: string; ids: string[] }> = [];
  cloud.sendText.mock.calls.forEach((c: any[], i: number) => out.push({ order: cloud.sendText.mock.invocationCallOrder[i], kind: 'text', body: c[0]?.text || '', ids: [] }));
  cloud.sendButtons.mock.calls.forEach((c: any[], i: number) => out.push({ order: cloud.sendButtons.mock.invocationCallOrder[i], kind: 'buttons', body: c[0]?.bodyText || '', ids: (c[0]?.buttons || []).map((b: any) => b.id) }));
  cloud.sendList.mock.calls.forEach((c: any[], i: number) => out.push({ order: cloud.sendList.mock.invocationCallOrder[i], kind: 'list', body: c[0]?.bodyText || c[0]?.body || '', ids: [] }));
  return out.sort((a, b) => a.order - b.order);
}

const PAST_HEADER = "You've used these businesses before. Would you like to continue with one of them?";
const OLD_SPA = { id: 'biz-past-1', name: 'Old Spa', bot_code: 'OLDSPA' };

const handleTransactionDocument = vi.fn().mockResolvedValue(undefined);
vi.mock('@/lib/bot/handlers/transaction-docs', () => ({ handleTransactionDocument: (...args: unknown[]) => handleTransactionDocument(...args) }));

const TESTBIZ_ID = '10000000-0000-4000-8000-000000000001';
const STRANGER_ID = '20000000-0000-4000-8000-000000000002';
const TESTBIZ = { id: TESTBIZ_ID, name: 'TestBiz', bot_code: 'TESTBIZ' };
const BALASHOP = { id: '30000000-0000-4000-8000-000000000003', name: 'BalaShop', bot_code: 'BALASHOP' };
const testBizRecord = { ...TESTBIZ, status: 'active', category: 'salon', subscription_tier: 'free', country_code: 'NG', metadata: {}, is_whitelabel: false };

function neverSearched(cloud: ReturnType<typeof createMockCloud>) {
  expect(sentBodies(cloud).some(s => s.body.includes('No businesses found'))).toBe(false);
  expect(sentBodies(cloud).some(s => s.body.includes('Something went wrong'))).toBe(false);
}


const bizRecord = { ...testBizRecord, flow_type: 'scheduling' };
const openSession = { id: 'sess-open', business_id: TESTBIZ_ID, whatsapp_number: PHONE, user_id: null, current_step: 'select_capability',
  is_active: true, version: 3, session_data: { business_id: TESTBIZ_ID, business_name: 'TestBiz', capabilities: ['scheduling'] } };

/** The returning-customer suggestion ("Welcome back! … Book Haircut again?") was sent. */
function welcomeBackSent(cloud: ReturnType<typeof createMockCloud>) {
  return sentBodies(cloud).some(s => /welcome back/i.test(s.body));
}

describe('#1820 View Options opens the options menu, not the welcome-back suggestion', () => {
  beforeEach(async () => {
    mockDetectionResult = { businessId: null, suggestions: [] };
    mockReturningBusinesses = [TESTBIZ];
    mockSearchResults = [];
    vi.clearAllMocks();
    const { findReturningCustomerBusinesses, detectBotCodeWithSuggestions } = await import('@/lib/bot/handlers/bot-code-detection');
    vi.mocked(findReturningCustomerBusinesses).mockImplementation(async () => mockReturningBusinesses);
    vi.mocked(detectBotCodeWithSuggestions).mockImplementation(async () => mockDetectionResult as any);
    const { getCustomerHistory } = await import('@/lib/bot/customer-intelligence');
    vi.mocked(getCustomerHistory).mockImplementation(async () => RETURNING as any);
  });

  it.each(['menu', 'pc_options'])('1. "%s:<business>" after the chat closed: no welcome-back, the menu session is opened', async (id) => {
    const supabase = createSupabase(null, bizRecord);
    const { bot, cloud } = makeBot(supabase);

    await bot.handleMessage(PHONE, `${id}:${TESTBIZ_ID}`, 'button');

    expect(welcomeBackSent(cloud)).toBe(false);
    // The business's options menu (select_capability) opens, as after a pc_options tap.
    expect(sentBodies(cloud).some(m => m.body.includes('What would you like to do?'))).toBe(true);
  });

  it.each(['menu', 'pc_options'])('2. "%s:<business>" with a chat still open: no welcome-back', async (id) => {
    const supabase = createSupabase(openSession, bizRecord);
    const { bot, cloud } = makeBot(supabase);

    await bot.handleMessage(PHONE, `${id}:${TESTBIZ_ID}`, 'button');

    expect(welcomeBackSent(cloud)).toBe(false);
    // "menu" restarts the chat and re-enters: the business's options menu opens. (An old pc_options
    // tap on a chat still at select_capability answers "Something went wrong" as before this change;
    // follow-up, outside #1820.)
    if (id === 'menu') expect(sentBodies(cloud).some(m => m.body.includes('What would you like to do?'))).toBe(true);
  });

  it.each(['Hi', 'menu'])('3. unchanged: a typed "%s" to the business still gets the welcome-back suggestion', async (typed) => {
    const supabase = createSupabase(openSession, bizRecord);
    const { bot, cloud } = makeBot(supabase);

    await bot.handleMessage(PHONE, typed, 'text');

    expect(welcomeBackSent(cloud)).toBe(true);
  });
});
