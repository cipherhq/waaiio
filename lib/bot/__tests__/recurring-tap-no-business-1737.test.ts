/**
 * #1737: a recurring-offer tap ("Set Up Recurring" and the frequency / consent / decline buttons)
 * when the chat has no business. On the shared number the session goes back to the directory after
 * a payment; the tap used to be searched as a business name. Now the business comes from the offer,
 * and only the customer the offer was made to may use it.
 * Real BotService.handleMessage(); the recurring engine and directory search are spies.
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

const mockHandleRecurring = vi.fn().mockResolvedValue({ handled: true });
vi.mock('@/lib/payments/recurring-setup', () => ({
  handleRecurringSetupInteraction: (...args: unknown[]) => mockHandleRecurring(...args),
}));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { resolveByBusinessId = vi.fn().mockResolvedValue(null); },
}));
const mockDirectorySearch = vi.fn().mockResolvedValue(null);
vi.mock('@/lib/bot/handlers/directory-search', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return { ...orig, handleDirectorySearch: (...args: unknown[]) => mockDirectorySearch(...args) };
});

const { BotService } = await import('@/lib/bot/bot.service');
const { MetaCloudSender } = await import('@/lib/channels/message-sender');

const PHONE = '+2348012345678';
const PHONE_N = '2348012345678';
const BIZ_A = 'biz-rec-001';
const BIZ_B = 'biz-rec-002';
const INTENT_ID = '11111111-2222-4333-8444-555555555555';
const USER_ID = 'user-rec-001';
const OTHER_USER = 'user-rec-999';
const SESSION_ID = 'sess-rec-001';

const BUSINESS_ROW = {
  id: BIZ_A, name: 'Test Business', slug: 'test-biz', category: 'other',
  flow_type: 'payment', subscription_tier: 'growth', trial_ends_at: null,
  metadata: {}, country_code: 'NG', is_whitelabel: false, payment_gateway: null,
  status: 'active', operating_hours: null, messaging_suspended: false,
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

let mockSession: Record<string, unknown> | null = null;
let mockIntent: Record<string, unknown> | null = null;
let mockProfile: Record<string, unknown> | null = null;
let intentQueries = 0;
let mockBusiness: Record<string, unknown> = BUSINESS_ROW;
let mockOwnChannel: Record<string, unknown> | null = null;

function createSupabase() {
  intentQueries = 0;
  return {
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'platform_settings') return makeChain({ value: false });
      if (table === 'bot_sessions') return makeChain(mockSession);
      if (table === 'businesses') return makeChain(mockBusiness);
      if (table === 'profiles') return makeChain(mockProfile);
      if (table === 'recurring_setup_intents') { intentQueries++; return makeChain(mockIntent); }
      if (table === 'whatsapp_channels') return makeChain(mockOwnChannel);
      if (table === 'own_number_health') return makeChain(null);
      if (table === 'blocked_phones') {
        const c = makeChain(null);
        c.select = vi.fn().mockReturnValue({ ...c, eq: vi.fn().mockReturnValue({ ...c, or: vi.fn().mockResolvedValue({ count: 0, error: null }) }) });
        return c;
      }
      return makeChain(null);
    }),
    rpc: vi.fn().mockImplementation((name: string) => {
      if (name === 'get_bot_context') {
        if (mockSession?.business_id) {
          return Promise.resolve({ data: { has_session: true, ambiguous: false, session: mockSession, business: BUSINESS_ROW,
            capabilities: [{ capability: 'payment', is_enabled: true, sort_order: 0 }], capability_overrides: [] }, error: null });
        }
        return Promise.resolve({ data: { has_session: !!mockSession, ambiguous: false, session: mockSession, business: null,
          capabilities: [], capability_overrides: [] }, error: null });
      }
      if (name === 'own_number_take') return Promise.resolve({ data: true, error: null });
      if (name === 'decline_recurring_offer') return Promise.resolve({ data: { declined: true }, error: null });
      return Promise.resolve({ data: { success: true, version: 1 }, error: null });
    }),
  };
}

/** The shared-number directory session a customer is left in after paying. */
function directorySession(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION_ID, user_id: USER_ID, business_id: null,
    whatsapp_number: PHONE_N, current_step: 'directory_search',
    session_data: { _detected_language: 'en', _directory_mode: true },
    is_active: true, version: 1,
    ...overrides,
  };
}

function makeBot() {
  const supabase = createSupabase();
  const cloud = createMockCloud();
  const sender = new MetaCloudSender(cloud as any, supabase as any);
  const bot = new BotService(supabase as any, sender, createStandaloneService(), createMockIntelligence() as any);
  return { bot, supabase, cloud, sender };
}

describe('#1737 recurring tap with no business on the chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession = directorySession();
    mockIntent = { business_id: BIZ_A, user_id: USER_ID };
    mockProfile = { id: USER_ID };
    mockBusiness = BUSINESS_ROW;
    mockOwnChannel = null;
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
    mockHandleRecurring.mockResolvedValue({ handled: true });
    mockAssertMessagingAllowed.mockResolvedValue(undefined);
  });

  it('Set Up Recurring (list row) in the directory session continues setup for the offer\'s business, no directory search', async () => {
    const { bot, sender } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'list');
    expect(mockHandleRecurring).toHaveBeenCalledTimes(1);
    const [, intentId, businessId, userId, phone, text] = mockHandleRecurring.mock.calls[0];
    expect([intentId, businessId, userId, phone, text]).toEqual([INTENT_ID, BIZ_A, USER_ID, PHONE, `recurring_setup:${INTENT_ID}`]);
    expect(mockDirectorySearch).not.toHaveBeenCalled();
    expect(sender.boundBusinessId).toBe(BIZ_A);
  });

  it('the same tap as a button, and the later frequency and consent buttons, go to the offer\'s business', async () => {
    for (const text of [`recurring_setup:${INTENT_ID}`, `recurring_freq:monthly:${INTENT_ID}`, `recurring_consent:confirm:${INTENT_ID}`]) {
      mockHandleRecurring.mockClear();
      const { bot } = makeBot();
      await bot.handleMessage(PHONE, text, 'button');
      expect(mockHandleRecurring).toHaveBeenCalledTimes(1);
      expect(mockHandleRecurring.mock.calls[0].slice(1, 6)).toEqual([INTENT_ID, BIZ_A, USER_ID, PHONE, text]);
    }
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('no session at all: the customer is identified by phone (profile) and setup continues', async () => {
    mockSession = null;
    const { bot } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'list');
    expect(mockHandleRecurring.mock.calls[0].slice(1, 4)).toEqual([INTENT_ID, BIZ_A, USER_ID]);
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('the engine\'s reply is sent for the offer\'s business', async () => {
    mockHandleRecurring.mockResolvedValue({ handled: true, message: 'Your recurring payment is already active!' });
    const { bot, cloud } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'list');
    const texts = cloud.sendText.mock.calls.map((c: any[]) => JSON.stringify(c));
    expect(texts.some((t: string) => t.includes('already active'))).toBe(true);
  });

  it('decline in the directory session declines with the offer\'s business and the customer', async () => {
    const { bot, supabase } = makeBot();
    await bot.handleMessage(PHONE, `recurring_decline:${INTENT_ID}`, 'button');
    const call = supabase.rpc.mock.calls.find((c: any[]) => c[0] === 'decline_recurring_offer');
    expect(call?.[1]).toEqual({ p_intent_id: INTENT_ID, p_business_id: BIZ_A, p_user_id: USER_ID });
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('another customer\'s offer: dropped with no reply, no engine call, no decline, no search, sender not bound', async () => {
    mockIntent = { business_id: BIZ_B, user_id: OTHER_USER };
    for (const text of [`recurring_setup:${INTENT_ID}`, `recurring_decline:${INTENT_ID}`]) {
      const { bot, supabase, cloud, sender } = makeBot();
      await bot.handleMessage(PHONE, text, 'button');
      expect(mockHandleRecurring).not.toHaveBeenCalled();
      expect(supabase.rpc.mock.calls.filter((c: any[]) => c[0] === 'decline_recurring_offer')).toHaveLength(0);
      expect(cloud.sendText).not.toHaveBeenCalled();
      expect(cloud.sendButtons).not.toHaveBeenCalled();
      expect(cloud.sendList).not.toHaveBeenCalled();
      expect(sender.boundBusinessId).not.toBe(BIZ_B);
    }
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('unknown offer id, or a customer with no profile: dropped with no reply and no search', async () => {
    mockIntent = null;
    let h = makeBot();
    await h.bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'list');
    expect(mockHandleRecurring).not.toHaveBeenCalled();
    expect(h.cloud.sendText).not.toHaveBeenCalled();

    mockIntent = { business_id: BIZ_A, user_id: USER_ID };
    mockSession = directorySession({ user_id: null });
    mockProfile = null;
    h = makeBot();
    await h.bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'list');
    expect(mockHandleRecurring).not.toHaveBeenCalled();
    expect(h.cloud.sendText).not.toHaveBeenCalled();
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('the offer\'s shop inactive, messaging-suspended, or blocking this customer: dropped with no reply and no engine call', async () => {
    for (const shop of [
      { ...BUSINESS_ROW, status: 'inactive' },
      { ...BUSINESS_ROW, messaging_suspended: true },
      { ...BUSINESS_ROW, metadata: { blocked_phones: [PHONE] } },
    ]) {
      mockBusiness = shop;
      const { bot, cloud, supabase } = makeBot();
      for (const text of [`recurring_setup:${INTENT_ID}`, `recurring_decline:${INTENT_ID}`]) {
        await bot.handleMessage(PHONE, text, 'button');
      }
      expect(mockHandleRecurring).not.toHaveBeenCalled();
      expect(supabase.rpc.mock.calls.filter((c: any[]) => c[0] === 'decline_recurring_offer')).toHaveLength(0);
      expect(cloud.sendText).not.toHaveBeenCalled();
      expect(cloud.sendButtons).not.toHaveBeenCalled();
    }
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('the offer\'s shop moved to its own number: the one fixed moved-shop reply, no recurring setup (Graphify on #1767)', async () => {
    mockBusiness = { ...BUSINESS_ROW, bot_code: 'RECSHOP', wa_method: 'own_phone', assigned_channel_id: 'ch-own-1', whatsapp_channel_id: null };
    mockOwnChannel = { channel_type: 'dedicated', business_id: BIZ_A, is_active: true, connection_status: 'active' };
    const { bot, cloud, supabase } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'button');
    await bot.handleMessage(PHONE, `recurring_decline:${INTENT_ID}`, 'button');
    expect(mockHandleRecurring).not.toHaveBeenCalled();
    expect(supabase.rpc.mock.calls.filter((c: any[]) => c[0] === 'decline_recurring_offer')).toHaveLength(0);
    const texts = cloud.sendText.mock.calls.map((c: any[]) => JSON.stringify(c));
    expect(texts.some((t: string) => t.includes('now has its own WhatsApp number'))).toBe(true);
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('a verified tap the engine cannot handle (it throws) still gets the engine\'s own error reply, never silence or a search', async () => {
    mockHandleRecurring.mockRejectedValue(new Error('boom'));
    const { bot, cloud } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'list');
    const texts = cloud.sendText.mock.calls.map((c: any[]) => JSON.stringify(c));
    expect(texts.some((t: string) => t.includes('Something went wrong with the recurring setup'))).toBe(true);
    expect(mockDirectorySearch).not.toHaveBeenCalled();
  });

  it('typed text that looks like a recurring id (not a tap) is not treated as a recurring tap', async () => {
    const { bot } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'text');
    expect(mockHandleRecurring).not.toHaveBeenCalled();
    expect(intentQueries).toBe(0);
  });

  it('a session with a business keeps the existing interceptor: that business and the session user', async () => {
    mockSession = directorySession({ business_id: BIZ_A, current_step: 'post_completion', session_data: { _detected_language: 'en' } });
    const { bot } = makeBot();
    await bot.handleMessage(PHONE, `recurring_setup:${INTENT_ID}`, 'button');
    expect(mockHandleRecurring.mock.calls[0].slice(1, 4)).toEqual([INTENT_ID, BIZ_A, USER_ID]);
    expect(intentQueries).toBe(0);
  });
});
