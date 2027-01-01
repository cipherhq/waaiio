/**
 * #1766: the waitlist "yes" reply wrote status 'confirmed', which the waitlist_entries CHECK
 * (migration 020: waiting, notified, converted, expired; never widened) rejects. Every status the
 * yes/no handler writes must be one the CHECK allows. The mock table refuses any other value,
 * as Postgres does. Real BotService.handleMessage().
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(), getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true), getDialingCodeMap: vi.fn().mockReturnValue({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 10 }) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 30, abuse_cooldown_soft_minutes: 5, abuse_cooldown_hard_minutes: 30, conversation_limits: { free: 200, growth: 1000, business: 5000 } }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/bot/translate', () => ({ translateBotResponse: vi.fn(async (t: string) => t), detectLanguage: vi.fn(async () => 'en'), getLanguageName: vi.fn(() => 'English') }));
vi.mock('@/lib/bot/handlers/global-queries', () => ({ handleGlobalQuery: vi.fn(async (opts: { session: unknown }) => ({ handled: false, session: opts.session })), isOrdersQuery: vi.fn(() => false) }));
vi.mock('@/lib/bot/handlers/escape-hatches', () => ({ HOME_PATTERN: /^home$/i, handleEscapeHatch: vi.fn().mockResolvedValue({ handled: false }) }));
vi.mock('@/lib/bot/keyword-service', () => ({ loadBotCustomConfig: vi.fn().mockResolvedValue({ welcome_buttons: [], quick_replies: [], default_reply: null }), matchQuickReply: vi.fn(() => null), loadUnifiedKeywords: vi.fn().mockResolvedValue([]), matchUnifiedKeyword: vi.fn(() => null) }));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(), CircuitBreakerOpenError: class extends Error {} }));
vi.mock('@/lib/bot/customer-intelligence', () => ({
  getCustomerHistory: vi.fn().mockResolvedValue({ isReturning: false, totalVisits: 0, ltvTier: 'new', lastServiceId: null, lastServiceName: null, lastFlowType: null, favoriteServiceId: null, favoriteServiceName: null }),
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

const mockParseSmartIntentHybrid = vi.fn().mockResolvedValue(null);
vi.mock('@/lib/bot/smart-intent', () => ({
  parseSmartIntent: vi.fn().mockResolvedValue(null),
  parseSmartIntentHybrid: (...args: unknown[]) => mockParseSmartIntentHybrid(...args),
  matchServiceFromKeywords: vi.fn().mockResolvedValue(null),
  matchProductsFromKeywords: vi.fn().mockResolvedValue([]),
  buildAcknowledgment: vi.fn().mockReturnValue(null),
}));

class MockMessagingSuspendedError extends Error {
  constructor(businessId: string, reason: string) {
    super(`Messaging suspended for business ${businessId}: ${reason}`);
    this.name = 'MessagingSuspendedError';
  }
}
const mockAssertMessagingAllowed = vi.fn().mockResolvedValue(undefined);
vi.mock('@/lib/channels/send-guard', () => ({
  assertMessagingAllowed: (...args: unknown[]) => mockAssertMessagingAllowed(...args),
  MessagingSuspendedError: MockMessagingSuspendedError,
}));

vi.mock('@/lib/bot/handlers/bot-code-detection', () => ({
  detectBotCode: vi.fn().mockResolvedValue(null),
  detectBotCodeWithSuggestions: vi.fn().mockResolvedValue({ businessId: null, suggestions: [] }),
  rankSuggestions: vi.fn().mockReturnValue([]),
  findReturningCustomerBusiness: vi.fn().mockResolvedValue(null),
  findReturningCustomerBusinesses: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/lib/bot/handlers/saved-cards', () => ({
  handleSaveCard: vi.fn().mockResolvedValue(undefined),
  handleRemoveCard: vi.fn().mockResolvedValue(undefined),
  handleCardPinStep: vi.fn().mockResolvedValue(undefined),
  handleReplacementPinStep: vi.fn().mockResolvedValue(undefined),
  findLatestSavedCardPaymentIdForPhone: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/payments/bot-recovery', () => ({
  recoverSavedCardPaymentForFlow: vi.fn().mockResolvedValue({ type: 'not_applicable' }),
}));
vi.mock('@/lib/payments/stale-payment-recovery', () => ({
  recoverByOrderReference: vi.fn().mockResolvedValue({ type: 'error', message: 'n/a' }),
  recoverByPaymentReference: vi.fn().mockResolvedValue({ type: 'error', message: 'n/a' }),
  recoverGeneric: vi.fn().mockResolvedValue({ type: 'error', message: 'n/a' }),
}));
const mockHandlePromoVerification = vi.fn().mockResolvedValue({ handled: false });
vi.mock('@/lib/bot/handlers/promo-verification', () => ({
  handlePromoVerification: (...args: unknown[]) => mockHandlePromoVerification(...args),
}));

const { BotService } = await import('@/lib/bot/bot.service');
const { MetaCloudSender } = await import('@/lib/channels/message-sender');

const PHONE = '+2348012345678';
const BIZ_A = 'biz-wl-001';
const ENTRY_ID = 'wl-entry-001';
/** The waitlist_entries status CHECK, migration 020 (020_new_capabilities.sql:111). */
const ALLOWED_STATUSES = ['waiting', 'notified', 'converted', 'expired'];

const BUSINESS_ROW = {
  id: BIZ_A, name: 'Test Business', slug: 'test-biz', category: 'other',
  flow_type: 'scheduling', subscription_tier: 'growth', trial_ends_at: null,
  metadata: {}, country_code: 'NG', is_whitelabel: false, payment_gateway: null,
  status: 'active', operating_hours: null, messaging_suspended: false, wa_method: 'shared',
};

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
      templates: { greeting: 'Welcome!', confirmation: '', reminder: '', orderConfirmation: '', paymentReceipt: '', orderStatus: '' },
      alias: null, welcome_buttons: [], quick_replies: [], default_reply: null,
      auto_reply_enabled: false, business_hours: null, away_message: null,
      instant_reply_enabled: false, instant_reply_message: null,
    }),
    checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true, plan: 'free', monthlyBookings: 0, monthlyLimit: 999, isWhitelabel: false }),
    fillTemplate: vi.fn().mockImplementation((t: string) => t),
    checkTierLimits: vi.fn().mockResolvedValue({ allowed: true, plan: 'free', monthlyBookings: 0, monthlyLimit: 999, isWhitelabel: false }),
  } as any;
}

function makeChain(tableData: unknown, thenable = true) {
  const chain: Record<string, any> = {};
  for (const m of ['eq', 'neq', 'or', 'is', 'in', 'not', 'lt', 'gt', 'gte', 'lte', 'ilike', 'like', 'limit', 'order', 'head', 'update', 'delete', 'upsert', 'filter', 'contains', 'containedBy', 'range', 'overlaps', 'textSearch', 'match', 'csv', 'returns']) chain[m] = vi.fn().mockReturnValue(chain);
  chain.single = vi.fn().mockResolvedValue({ data: tableData, error: null });
  chain.maybeSingle = vi.fn().mockResolvedValue({ data: tableData, error: null });
  chain.select = vi.fn().mockReturnValue(chain);
  chain.insert = vi.fn().mockImplementation(() => {
    const ic = makeChain(tableData, true);
    ic.select = vi.fn().mockImplementation(() => makeChain(tableData, false));
    return ic;
  });
  if (thenable) {
    const rv = { data: tableData, error: null, count: 0 };
    chain.then = (ok?: (v: any) => any, er?: (e: any) => any) => Promise.resolve(rv).then(ok, er);
    chain.catch = (er?: (e: any) => any) => Promise.resolve(rv).catch(er);
  }
  return chain;
}

let waitlistUpdates: Record<string, unknown>[] = [];
let refusedUpdates: Record<string, unknown>[] = [];

function createSupabase() {
  waitlistUpdates = [];
  refusedUpdates = [];
  return {
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'platform_settings') return makeChain({ value: false });
      if (table === 'bot_sessions') return makeChain(null);
      if (table === 'businesses') return makeChain(BUSINESS_ROW);
      if (table === 'waitlist_entries') {
        const chain = makeChain({ id: ENTRY_ID, business_id: BIZ_A, customer_name: 'Ada', service_id: null });
        chain.update = vi.fn().mockImplementation((row: Record<string, unknown>) => {
          const ok = row.status === undefined || ALLOWED_STATUSES.includes(row.status as string);
          (ok ? waitlistUpdates : refusedUpdates).push(row);
          const result = ok ? { data: null, error: null }
            : { data: null, error: { code: '23514', message: 'new row violates check constraint "waitlist_entries_status_check"' } };
          const uc: Record<string, any> = {};
          for (const m of ['eq', 'in', 'is', 'select']) uc[m] = vi.fn().mockReturnValue(uc);
          uc.then = (res?: (v: any) => any, rej?: (e: any) => any) => Promise.resolve(result).then(res, rej);
          return uc;
        });
        return chain;
      }
      if (table === 'blocked_phones') {
        const c = makeChain(null);
        c.select = vi.fn().mockReturnValue({ ...c, eq: vi.fn().mockReturnValue({ ...c, or: vi.fn().mockResolvedValue({ count: 0, error: null }) }) });
        return c;
      }
      return makeChain(null);
    }),
    rpc: vi.fn().mockImplementation((name: string) => {
      if (name === 'get_bot_context') {
        return Promise.resolve({ data: { has_session: false, ambiguous: false, session: null, business: BUSINESS_ROW,
          capabilities: [{ capability: 'scheduling', is_enabled: true, sort_order: 0 }], capability_overrides: [] }, error: null });
      }
      return Promise.resolve({ data: { success: true, version: 1 }, error: null });
    }),
  };
}

function makeBot() {
  const supabase = createSupabase();
  const cloud = createMockCloud();
  const bot = new BotService(supabase as any, new MetaCloudSender(cloud as any, supabase as any), createStandaloneService(), createMockIntelligence() as any);
  return { bot, supabase, cloud };
}

// The first handleMessage lazily loads the bot's flow modules; on a cold, busy CI runner that alone
// passed the 5s default (warm local caches hide it). Same budget as transaction-followups.test.ts.
describe('#1766 waitlist yes/no writes only statuses the CHECK allows', { timeout: 60_000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAssertMessagingAllowed.mockResolvedValue(undefined);
  });

  it('"yes" to a notified entry writes no refused status; the entry stays notified for the booking to convert it', async () => {
    const { bot, cloud } = makeBot();
    await bot.handleMessage(PHONE, 'yes', 'text');
    expect(refusedUpdates).toEqual([]);
    // No status change at "yes": the entry stays `notified`, which is what markWaitlistConverted
    // (lib/waitlist/auto-notify.ts) looks for when the booking is paid.
    expect(waitlistUpdates.filter(u => u.status !== undefined)).toEqual([]);
    const texts = cloud.sendText.mock.calls.map((c: any[]) => JSON.stringify(c));
    expect(texts.some((t: string) => t.includes("Let's get you booked") && t.includes('Test Business'))).toBe(true);
  });

  it('"yeah" and "yep" behave the same as "yes"', async () => {
    for (const word of ['yeah', 'yep']) {
      const { bot } = makeBot();
      await bot.handleMessage(PHONE, word, 'text');
      expect(refusedUpdates).toEqual([]);
      expect(waitlistUpdates.filter(u => u.status !== undefined)).toEqual([]);
    }
  });

  it('"no" still releases the spot as expired (allowed) and says so', async () => {
    const { bot, cloud } = makeBot();
    await bot.handleMessage(PHONE, 'no', 'text');
    expect(refusedUpdates).toEqual([]);
    expect(waitlistUpdates).toEqual([{ status: 'expired' }]);
    const texts = cloud.sendText.mock.calls.map((c: any[]) => JSON.stringify(c));
    expect(texts.some((t: string) => t.includes('released the spot'))).toBe(true);
  });
});
