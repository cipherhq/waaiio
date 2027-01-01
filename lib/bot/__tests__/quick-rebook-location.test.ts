/**
 * Quick rebook and branches: scheduling starts at select_location, so a rebook
 * must keep the last booking's branch or ask for one, never book without it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Module-level mocks (installed BEFORE BotService is imported) ──

vi.mock('@/lib/trial-status', () => ({
  resolveLimitTier: vi.fn(async (_s: unknown, _b: unknown, t?: string | null) => (t === 'growth' || t === 'business' ? t : 'free')),
  resolveTrialCredit: vi.fn().mockResolvedValue(false),
  resolveTrialStatus: vi.fn().mockResolvedValue(false),
  // M525: feature trial clock (businesses.feature_trial_ends_at). Default: none.
  resolveFeatureTrialEndsAt: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 10 }),
}));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(), getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true), getDialingCodeMap: vi.fn().mockReturnValue({}) }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 30 }),
}));
vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock('@/lib/bot/translate', () => ({
  translateBotResponse: vi.fn(async (text: string) => text),
  detectLanguage: vi.fn(async () => 'en'),
  getLanguageName: vi.fn(() => 'English'),
}));
// handleGlobalQuery must preserve the session reference — return { handled: false, session: <passed session> }
vi.mock('@/lib/bot/handlers/global-queries', () => ({
  handleGlobalQuery: vi.fn(async (opts: { session: unknown }) => ({ handled: false, session: opts.session })),
  isOrdersQuery: vi.fn(() => false),
}));
vi.mock('@/lib/bot/handlers/escape-hatches', () => ({
  HOME_PATTERN: /^home$/i,
  handleEscapeHatch: vi.fn().mockResolvedValue({ handled: false }),
}));
vi.mock('@/lib/bot/keyword-service', () => ({
  loadBotCustomConfig: vi.fn().mockResolvedValue({ welcome_buttons: [], quick_replies: [], default_reply: null }),
  matchQuickReply: vi.fn(() => null),
  loadUnifiedKeywords: vi.fn().mockResolvedValue([]),
  matchUnifiedKeyword: vi.fn(() => null),
}));
vi.mock('@/lib/bot/confidence-policy', () => ({
  loadConversationConfig: vi.fn().mockResolvedValue({ aiEnabled: false }),
}));
vi.mock('@/lib/bot/automation/rules-engine', () => ({
  evaluateRules: vi.fn().mockResolvedValue(undefined),
}));

import { BotService } from '../bot.service';
import type { BotSession } from '../bot-types';
import { createCaptureSender } from './bot-harness';
import type { StandaloneService } from '../standalone.service';
import type { BotIntelligenceService } from '../bot-intelligence';
import { resolveTrialCredit, resolveFeatureTrialEndsAt } from '@/lib/trial-status';

// ── Helpers ──

/** Create a table-aware Supabase mock that returns configured data per-table. */
function createTableMock(config: {
  activeSession?: Record<string, unknown> | null;
  business?: Record<string, unknown> | null;
  capabilities?: Array<{ capability: string; is_enabled: boolean; sort_order: number }>;
  overrides?: string[];
  /** Track all update calls for assertions */
  updateTracker?: Array<{ table: string; data: unknown }>;
  /** business_locations rows (all businesses); the mock applies the eq filters. */
  locations?: Array<{ id: string; name: string; business_id: string; is_active: boolean }>;
  locationsError?: boolean;
}) {
  const updateTracker = config.updateTracker || [];

  function makeChain(resolveData: unknown = null, resolveError: unknown = null) {
    const chain: Record<string, any> = {};
    for (const m of ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'or', 'in', 'is', 'not', 'ilike', 'like', 'gte', 'lte', 'gt', 'lt', 'order', 'limit', 'range', 'filter', 'match', 'contains', 'containedBy']) {
      chain[m] = vi.fn().mockReturnValue(chain);
    }
    chain.single = vi.fn().mockResolvedValue({ data: resolveData, error: resolveError });
    chain.maybeSingle = vi.fn().mockResolvedValue({ data: resolveData, error: null });
    return chain;
  }

  return {
    from: vi.fn((table: string) => {
      // Session lookup: bot_sessions
      if (table === 'bot_sessions') {
        const chain = makeChain(config.activeSession);
        // Track session updates
        const origUpdate = chain.update;
        chain.update = vi.fn((data: unknown) => {
          updateTracker.push({ table: 'bot_sessions', data });
          return origUpdate(data);
        });
        chain.delete = vi.fn().mockReturnValue(chain);
        return chain;
      }

      // Business lookup
      if (table === 'businesses') {
        return makeChain(config.business);
      }

      // Capability rows (Point A re-resolution)
      if (table === 'business_capabilities') {
        const capData = { data: config.capabilities ?? [], error: null };
        const resolved = Promise.resolve(capData);
        const chain: Record<string, any> = {};
        for (const m of ['select', 'eq', 'order', 'not']) chain[m] = () => chain;
        chain.then = resolved.then.bind(resolved);
        chain.catch = resolved.catch.bind(resolved);
        return chain;
      }

      // Overrides
      if (table === 'capability_overrides') {
        const ovData = { data: (config.overrides || []).map(c => ({ capability: c })), error: null };
        const resolved = Promise.resolve(ovData);
        const chain: Record<string, any> = {};
        for (const m of ['select', 'eq']) chain[m] = () => chain;
        chain.then = resolved.then.bind(resolved);
        chain.catch = resolved.catch.bind(resolved);
        return chain;
      }

      // platform_settings (maintenance mode check)
      if (table === 'platform_settings') {
        return makeChain({ value: false });
      }

      // services table (for quick_rebook service fetch)
      if (table === 'services') {
        return makeChain({ price: 50, duration_minutes: 30, deposit_amount: 0, billing_type: 'one_time', recurring_interval: null, max_capacity: 1, buffer_minutes: 0, available_days: [], available_from: null, available_to: null, requires_staff: false, staff_ids: [], allow_staff_selection: false, metadata: null, is_class: false, class_schedule: [], auto_approve: true, service_type: 'booking' });
      }

      // Branches: apply the eq filters the caller sends, so a query that forgets to scope by business fails
      if (table === 'business_locations') {
        const filters: Array<[string, unknown]> = [];
        const chain: Record<string, any> = {};
        chain.select = () => chain;
        chain.eq = (col: string, val: unknown) => { filters.push([col, val]); return chain; };
        chain.order = (col: string, o: { ascending: boolean }) => { filters.push([`order:${col}`, o.ascending]); return chain; };
        chain.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
          if (config.locationsError) return Promise.resolve({ data: null, error: { message: 'read failed' } }).then(ok, bad);
          const rows = (config.locations || []).filter(r => filters.every(([c, v]) => c.startsWith('order:') || (r as Record<string, unknown>)[c] === v))
            .map(r => ({ id: r.id, name: r.name }));
          locationReads.push(filters);
          return Promise.resolve({ data: rows, error: null }).then(ok, bad);
        };
        return chain;
      }

      // Default catch-all
      return makeChain();
    }),
    rpc: vi.fn().mockImplementation((name: string, params?: Record<string, unknown>) => {
      if (name === 'update_session_cas') {
        return Promise.resolve({ data: { success: true, version: 1 }, error: null });
      }
      if (name === 'deactivate_session_atomic') {
        return Promise.resolve({ data: { success: true }, error: null });
      }
      // #266: bot service now calls get_bot_context(phone, NULL) for unresolved sessions.
      // Return capabilities: null and capability_overrides: null so Point A revalidation
      // always falls through to the DB path — which is what these tests exercise.
      if (name === 'get_bot_context') {
        if (config.activeSession && params?.p_business_id === null) {
          return Promise.resolve({
            data: {
              has_session: true,
              ambiguous: false,
              session: config.activeSession,
              business: config.business ?? null,
              capabilities: null,
              capability_overrides: null,
            },
            error: null,
          });
        }
        return Promise.resolve({ data: { has_session: false, session: null, business: null, capabilities: null, capability_overrides: null }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    }),
    storage: { from: vi.fn(() => ({ upload: vi.fn(), createSignedUrl: vi.fn(), getPublicUrl: vi.fn() })) },
  } as any;
}

function createMockStandalone(): StandaloneService {
  return {
    loadWhatsAppConfigBundle: vi.fn().mockResolvedValue({
      templates: { greeting: 'Welcome!' },
      welcome_buttons: [],
      auto_reply_enabled: false,
      business_hours: null,
      alias: null,
    }),
    checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true, isWhitelabel: false }),
    fillTemplate: vi.fn((t: string) => t),
    getBotAlias: vi.fn().mockResolvedValue(null),
  } as any;
}

function createMockIntelligence(): BotIntelligenceService {
  return {
    isTimedOut: vi.fn(() => ({ timedOut: false, remaining: 0 })),
    containsProfanity: vi.fn(() => false),
    recordProfanity: vi.fn(() => ({ timeout: false, warn: false })),
    resetAbuse: vi.fn(),
    getHelpText: vi.fn(() => 'Help text'),
    getPersonaGreeting: vi.fn((_a: string, name: string) => `Hi from ${name}`),
    getContextualHelp: vi.fn(() => 'Help'),
  } as any;
}

const TEST_PHONE = '+2341234567890';
const TEST_BIZ_ID = 'biz-test-001';

// Reset trial credit mock before each test — fail closed by default.
// Individual tests that exercise active-trial paths must override to true.
beforeEach(() => {
  vi.mocked(resolveTrialCredit).mockResolvedValue(false);
  vi.mocked(resolveFeatureTrialEndsAt).mockResolvedValue(null);
});

// ═══════════════════════════════════════════════════════
// 1. QUICK_REBOOK — actual BotService.handleMessage

const locationReads: Array<Array<[string, unknown]>> = [];
const OTHER_BIZ = 'biz-other-999';
const loc = (id: string, business_id = TEST_BIZ_ID, is_active = true) => ({ id, name: `Branch ${id}`, business_id, is_active });

/** Tap "quick_rebook" for a scheduling rebook; return the step and data the tap saved and what the executor got. */
async function tapRebook(opts: { saved?: string | null; locations?: ReturnType<typeof loc>[]; locationsError?: boolean; flowType?: string }) {
  locationReads.length = 0;
  const sender = createCaptureSender();
  const supabase = createTableMock({
    activeSession: {
      id: 'sess-rebook-loc', whatsapp_number: TEST_PHONE, user_id: null, business_id: TEST_BIZ_ID,
      current_step: 'select_capability',
      session_data: {
        capabilities: ['scheduling', 'appointment'], _quick_rebook_service_id: 'svc-123',
        _quick_rebook_service_name: 'Haircut', _rebook_flow_type: opts.flowType ?? 'scheduling',
        _rebook_is_giving: false, _quick_rebook_sent: true, _quick_rebook_location_id: opts.saved ?? null,
        business_id: TEST_BIZ_ID, business_name: 'Test Salon', business_category: 'salon',
      },
      is_active: true, expires_at: new Date(Date.now() + 86400000).toISOString(), version: 0,
    },
    business: { id: TEST_BIZ_ID, status: 'active', subscription_tier: 'growth', trial_ends_at: null, category: 'salon' },
    capabilities: [{ capability: 'scheduling', is_enabled: true, sort_order: 0 }, { capability: 'appointment', is_enabled: true, sort_order: 1 }],
    locations: opts.locations, locationsError: opts.locationsError,
  });
  const bot = new BotService(supabase, sender, createMockStandalone(), createMockIntelligence());
  const execute = vi.spyOn((bot as unknown as { flowExecutor: { execute: (...a: unknown[]) => Promise<void> } }).flowExecutor, 'execute')
    .mockResolvedValue(undefined);
  await bot.handleMessage(TEST_PHONE, 'quick_rebook', 'text');
  const cas = supabase.rpc.mock.calls.filter((c: unknown[]) => c[0] === 'update_session_cas')
    .map((c: unknown[]) => c[1] as { p_current_step: string; p_session_data: Record<string, unknown> })
    .find((c: { p_session_data: Record<string, unknown> }) => c.p_session_data._repeat_selection_id === 'svc-123');
  expect(cas, 'the rebook tap saved the session').toBeDefined();
  expect(execute).toHaveBeenCalledTimes(1);
  const [, input, session] = execute.mock.calls[0] as [string, string, BotSession];
  return { step: cas!.p_current_step, data: cas!.p_session_data, input, session };
}

describe('quick rebook keeps the branch (select_location comes first in scheduling)', () => {
  it('keeps the last booking\'s branch when it is still active here, and goes straight on with the service', async () => {
    const r = await tapRebook({ saved: 'loc-b', locations: [loc('loc-a'), loc('loc-b')] });
    expect(r.step).toBe('select_service');
    expect(r.data.location_id).toBe('loc-b');
    expect(r.data._location_name).toBe('Branch loc-b');
    expect(r.input).toBe('svc-123');
    expect(r.session.current_step).toBe('select_service');
    expect(r.data._quick_rebook_location_id).toBeUndefined();
    // Read only this business's active branches, in select_location's order
    expect(locationReads).toEqual([[['business_id', TEST_BIZ_ID], ['is_active', true],
      ['order:is_primary', false], ['order:name', true], ['order:id', true]]]);
  });

  it('asks for the branch first when the saved one is no longer active and there are several', async () => {
    const r = await tapRebook({ saved: 'loc-old', locations: [loc('loc-old', TEST_BIZ_ID, false), loc('loc-a'), loc('loc-b')] });
    expect(r.step).toBe('select_location');
    expect(r.data.location_id).toBeUndefined();
    // The location list is prompted (no answer passed); the service is picked after it
    expect(r.input).toBe('');
    expect((r.data._step_history as string[])).toEqual(['select_capability', 'select_location']);
  });

  it('never uses a saved branch that is inactive, even when it is the shop\'s only branch row', async () => {
    const r = await tapRebook({ saved: 'loc-old', locations: [loc('loc-old', TEST_BIZ_ID, false)] });
    expect(r.step).toBe('select_service');
    expect(r.data.location_id).toBeUndefined();
  });

  it('never uses a saved branch that belongs to another business', async () => {
    const r = await tapRebook({ saved: 'loc-x', locations: [loc('loc-x', OTHER_BIZ), loc('loc-a'), loc('loc-b')] });
    expect(r.step).toBe('select_location');
    expect(r.data.location_id).toBeUndefined();
  });

  it('uses the only active branch of a one-branch shop, as select_location does', async () => {
    const r = await tapRebook({ saved: null, locations: [loc('loc-only'), loc('loc-x', OTHER_BIZ)] });
    expect(r.step).toBe('select_service');
    expect(r.data.location_id).toBe('loc-only');
    expect(r.input).toBe('svc-123');
  });

  it('is unchanged for a shop with no branches', async () => {
    const r = await tapRebook({ saved: null, locations: [] });
    expect(r.step).toBe('select_service');
    expect(r.data.location_id).toBeUndefined();
    expect(r.input).toBe('svc-123');
  });

  it('lets select_location decide when the branch read fails', async () => {
    const r = await tapRebook({ saved: 'loc-b', locationsError: true });
    expect(r.step).toBe('select_location');
    expect(r.data.location_id).toBeUndefined();
    expect(r.input).toBe('');
  });

  it('does not read branches for an appointment rebook', async () => {
    const r = await tapRebook({ saved: 'loc-b', locations: [loc('loc-a'), loc('loc-b')], flowType: 'appointment' });
    expect(r.step).toBe('select_appointment');
    expect(r.data.location_id).toBeUndefined();
    expect(locationReads).toEqual([]);
  });
});
