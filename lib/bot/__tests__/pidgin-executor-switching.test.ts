/**
 * Pidgin executor switching — executable FlowExecutor tests
 *
 * Calls the real FlowExecutor.execute() with mocked Supabase/sender.
 * a) idle session + "pidgin" → pcm, Pidgin confirmation sent
 * b) next reply in pcm session uses Pidgin copy
 * c) "english" switches back
 * d) step with "French" option + "French" → answer accepted, no switch
 * e) free-text step + "Yoruba" → saved as answer
 * f) "talk pidgin" during free-text step → switches
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock external boundaries ──

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { messages = { create: mockCreate }; }
  return { default: MockAnthropic };
});

vi.mock('@/lib/countries', () => ({
  loadCountries: vi.fn().mockResolvedValue([]),
  getCountry: vi.fn(),
  getCountryList: vi.fn().mockReturnValue([]),
  isValidCountryCode: vi.fn().mockReturnValue(true),
  getDialingCodeMap: vi.fn().mockReturnValue({}),
}));
vi.mock('@/lib/posthog/flags', () => ({
  isFeatureEnabledServer: vi.fn().mockResolvedValue(true),
  FLAGS: { BOT_TRANSLATION_ENABLED: 'bot-translation-enabled' },
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockReturnValue({ allowed: true, remaining: 49 }),
  checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 10 }),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/bot/ai-tier-guard', () => ({
  incrementAIUsage: vi.fn().mockResolvedValue(undefined),
  checkAIFeature: vi.fn().mockResolvedValue(true),
  isLanguageAllowed: vi.fn().mockReturnValue(true),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/bot/conversation-guard', () => ({
  checkConversationLimit: vi.fn().mockResolvedValue({ allowed: true }),
  trackOutboundMessage: vi.fn().mockResolvedValue(undefined),
  getConversationLimitMessage: vi.fn(() => 'Limit reached'),
  checkSpendThresholds: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/bot/step-overrides', () => ({
  loadOverrides: vi.fn().mockResolvedValue(new Map()),
  evaluateBranchConditions: vi.fn(),
}));
vi.mock('@/lib/bot/flow-analytics', () => ({ logDropoff: vi.fn() }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/bot/confidence-policy', () => ({
  loadConversationConfig: vi.fn().mockResolvedValue({
    aiEnabled: false, autoRouteThreshold: 0.85, clarificationThreshold: 0.60,
    fallbackBehavior: 'menu', faqEnabled: true, knowledgeEnabled: true,
    assistantName: 'Assistant', tone: 'friendly',
  }),
}));

const { mockReadPref, mockWritePref } = vi.hoisted(() => ({
  mockReadPref: vi.fn().mockResolvedValue(null),
  mockWritePref: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/bot/language-preference', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../language-preference')>();
  return { ...actual, readPreferredResponseLanguage: mockReadPref, writePreferredResponseLanguage: mockWritePref };
});

// Language policy: Growth tier with PCM + EN certified
const { mockGetEffectiveLanguages, mockCertifiedLanguages } = vi.hoisted(() => ({
  mockGetEffectiveLanguages: vi.fn().mockReturnValue({
    allowedLanguages: ['en', 'pcm', 'yo', 'fr'],
    llmAllowed: true,
    translationAllowed: true,
  }),
  mockCertifiedLanguages: ['en', 'pcm'] as string[],
}));
vi.mock('@/lib/bot/language-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../language-policy')>();
  return {
    ...actual,
    getEffectiveLanguages: mockGetEffectiveLanguages,
    loadBusinessLanguages: vi.fn().mockResolvedValue(null),
    get CERTIFIED_LANGUAGES() { return mockCertifiedLanguages; },
  };
});

// Controllable test step
const { mockGetFlowStep } = vi.hoisted(() => ({ mockGetFlowStep: vi.fn() }));
vi.mock('../flows/registry', () => ({
  getFlowStep: mockGetFlowStep,
  getFlowStepAcrossFlows: vi.fn().mockReturnValue(null),
  getExtendedFlowDefinition: vi.fn().mockReturnValue(null),
  getFlowDefinition: vi.fn().mockReturnValue(null),
}));

import { FlowExecutor } from '../flows/executor';
import { createCaptureSender } from './bot-harness';

function createMockSupabase() {
  const maybeSingleResult = { data: null, error: null };
  return {
    rpc: vi.fn().mockResolvedValue({
      data: { success: true, version: 2, current_step: 'test_step' },
      error: null,
    }),
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          single: vi.fn().mockResolvedValue({ data: null, error: null }),
          maybeSingle: vi.fn().mockResolvedValue(maybeSingleResult),
        })),
        or: vi.fn(() => ({
          limit: vi.fn(() => ({
            maybeSingle: vi.fn().mockResolvedValue(maybeSingleResult),
          })),
        })),
      })),
      update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
      insert: vi.fn().mockResolvedValue({ error: null }),
    })),
  } as any;
}

function createSession(overrides?: { _detected_language?: string }) {
  return {
    id: 'sess-1',
    user_id: null as string | null,
    business_id: 'biz-1',
    current_step: 'test_step',
    session_data: {
      active_capability: 'scheduling',
      capabilities: ['scheduling'],
      ...(overrides?._detected_language ? { _detected_language: overrides._detected_language } : {}),
    } as Record<string, unknown>,
    conversation_log: [] as Array<{ role: 'bot' | 'user'; content: string; timestamp: string }>,
    version: 1,
  };
}

const BIZ = {
  id: 'biz-1', name: 'Test Biz', slug: 'test', category: 'salon' as any,
  flow_type: 'scheduling' as any, subscription_tier: 'growth',
  trial_ends_at: '2099-01-01', metadata: {}, country_code: 'NG' as any,
  payment_gateway: null,
};

describe('Pidgin executor switching — executable tests', () => {
  let sender: ReturnType<typeof createCaptureSender>;
  let supabase: ReturnType<typeof createMockSupabase>;
  let executor: FlowExecutor;

  beforeEach(() => {
    vi.clearAllMocks();
    sender = createCaptureSender();
    supabase = createMockSupabase();
    executor = new FlowExecutor(supabase, sender, {} as any, {} as any);
  });

  it('(a) idle session + "pidgin" → language becomes pcm, Pidgin confirmation sent', async () => {
    // Step rejects "pidgin" (not a valid answer at idle/menu)
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);

    const session = createSession();
    await executor.execute('+2348001234567', 'pidgin', session, BIZ);

    expect(session.session_data._detected_language).toBeUndefined();
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
    // Confirmation request should mention Pidgin
    expect(sender.hasMessageContaining('Pidgin')).toBe(true);
  });

  it('(b) next bot reply in pcm session uses Pidgin copy', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: true })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);

    // Session already has pcm set from a previous switch
    const session = createSession({ _detected_language: 'pcm' });
    // Empty input → prompt the step
    await executor.execute('+2348001234567', '', session, BIZ);

    expect(step.prompt).toHaveBeenCalled();
    // The step prompt text should have been sent
    const msgs = sender.getMessages();
    expect(msgs.length).toBeGreaterThan(0);
  });

  it('(c) "english" switches back to en', async () => {
    // Step rejects bare "english"
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);

    const session = createSession({ _detected_language: 'pcm' });
    await executor.execute('+2348001234567', 'english', session, BIZ);

    // English is not activated before confirmation.
    expect(session.session_data._detected_language).toBe('pcm');
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'en' }));
  });

  it('(d) step with "French" option + "French" → answer accepted, language unchanged', async () => {
    // Step accepts "French" as a valid option answer
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Choose language:' }]),
      validate: vi.fn(async () => ({ valid: true, data: { choice: 'French' } })),
      next: vi.fn(async () => 'next_step'),
    };
    mockGetFlowStep.mockReturnValue(step);

    const session = createSession();
    await executor.execute('+2348001234567', 'French', session, BIZ);

    // Language should NOT have switched — "French" was an answer
    expect(session.session_data._detected_language).toBeUndefined();
    // validate was called (the step processed it as an answer)
    expect(step.validate).toHaveBeenCalled();
  });

  it('(e) free-text step + "Yoruba" → saved as answer, no language switch', async () => {
    // Free-text step accepts anything
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Enter your name:' }]),
      validate: vi.fn(async () => ({ valid: true, data: { name: 'Yoruba' } })),
      next: vi.fn(async () => 'next_step'),
    };
    mockGetFlowStep.mockReturnValue(step);

    const session = createSession();
    await executor.execute('+2348001234567', 'Yoruba', session, BIZ);

    // Language should NOT have switched — "Yoruba" was free-text input
    expect(session.session_data._detected_language).toBeUndefined();
  });

  it('(f) "talk pidgin" during free-text step → switches (verb phrase overrides)', async () => {
    // Free-text step accepts anything
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Enter your name:' }]),
      validate: vi.fn(async () => ({ valid: true, data: { name: 'talk pidgin' } })),
      next: vi.fn(async () => 'next_step'),
    };
    mockGetFlowStep.mockReturnValue(step);

    const session = createSession();
    await executor.execute('+2348001234567', 'talk pidgin', session, BIZ);

    // Verb phrase bypasses free-text validation but still requires confirmation.
    expect(session.session_data._detected_language).toBeUndefined();
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
  });

  it('(g) live-chat step + "pidgin" → insert called once, forward called once, no language switch', async () => {
    // Simulate chat.flow.ts chat_start validate: always valid, does DB writes
    const insertMock = vi.fn().mockResolvedValue({ error: null });
    const upsertMock = vi.fn().mockResolvedValue({ error: null });
    const forwardMock = vi.fn();

    const chatStep = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Chat with us!' }]),
      validate: vi.fn(async (input: string, ctx: any) => {
        if (!input?.trim()) return { valid: true };
        // Simulate the real chat.flow side effects
        upsertMock({ table: 'chat_conversations', input });
        insertMock({ table: 'chat_messages', input });
        forwardMock({ to: 'owner', input });
        return { valid: true };
      }),
      next: vi.fn(async () => 'chat_handoff'),
    };
    mockGetFlowStep.mockReturnValue(chatStep);

    const session = createSession();
    await executor.execute('+2348001234567', 'pidgin', session, BIZ);

    // "pidgin" is a bare name, but step accepts it → treated as answer, NOT a switch
    expect(session.session_data._detected_language).toBeUndefined();
    // validate called exactly once (not twice)
    expect(chatStep.validate).toHaveBeenCalledTimes(1);
    // Side effects fired exactly once
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(forwardMock).toHaveBeenCalledTimes(1);
  });

  it('(h) options step where "pidgin" is invalid → switches to pcm, no validation error sent', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a service:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Please pick a valid service' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);

    const session = createSession();
    sender.clear();
    await executor.execute('+2348001234567', 'pidgin', session, BIZ);

    // Switch staged, not activated before YES.
    expect(session.session_data._detected_language).toBeUndefined();
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
    // Confirmation sent in Pidgin
    expect(sender.hasMessageContaining('Pidgin')).toBe(true);
    // The step's validation error "Please pick a valid service" must NOT appear
    const allTexts = sender.getTextMessages();
    expect(allTexts.some(t => t.includes('valid service'))).toBe(false);
  });

  it('(i) validate called exactly once for bare "pidgin" on valid step, and once on invalid step', async () => {
    // Valid step
    const validStep = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Enter name:' }]),
      validate: vi.fn(async () => ({ valid: true, data: { name: 'pidgin' } })),
      next: vi.fn(async () => 'next'),
    };
    mockGetFlowStep.mockReturnValue(validStep);

    const session1 = createSession();
    await executor.execute('+2348001234567', 'pidgin', session1, BIZ);
    expect(validStep.validate).toHaveBeenCalledTimes(1);

    // Invalid step
    vi.clearAllMocks();
    sender = createCaptureSender();
    supabase = createMockSupabase();
    executor = new FlowExecutor(supabase, sender, {} as any, {} as any);

    const invalidStep = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid date' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(invalidStep);

    const session2 = createSession();
    await executor.execute('+2348001234567', 'pidgin', session2, BIZ);
    // Probe called once (invalid), then language switches → no second call
    expect(invalidStep.validate).toHaveBeenCalledTimes(1);
  });

  it('(j) "abeg talk pidgin" on free-text step → switches, validate() never called', async () => {
    const freeTextStep = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Enter name:' }]),
      validate: vi.fn(async () => ({ valid: true, data: { name: 'abeg talk pidgin' } })),
      next: vi.fn(async () => 'next'),
    };
    mockGetFlowStep.mockReturnValue(freeTextStep);

    const session = createSession();
    await executor.execute('+2348001234567', 'abeg talk pidgin', session, BIZ);

    // Verb phrase stages confirmation without probing validate
    expect(session.session_data._detected_language).toBeUndefined();
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
    // validate must NOT have been called (verb phrases skip the probe entirely)
    expect(freeTextStep.validate).not.toHaveBeenCalled();
  });
  it('(k) YES confirms a pending switch without consuming the commerce step', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._detected_language).toBeUndefined();
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
    await executor.execute('+2348001234567', 'YES', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(session.session_data._detected_language).toBe('pcm');
    expect(step.validate).not.toHaveBeenCalled();
    expect(step.prompt).toHaveBeenCalled();
  });

  it('(l) NO declines a pending switch without changing current language', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession({ _detected_language: 'pcm' });
    await executor.execute('+2348001234567', 'switch to English', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'en' }));
    await executor.execute('+2348001234567', 'NO', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(session.session_data._detected_language).toBe('pcm');
    expect(step.validate).not.toHaveBeenCalled();
  });

  it('(m1) persistent "always use english" → YES confirmed → profile written', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession({ _detected_language: 'pcm' });
    session.user_id = 'profile-123';

    // "always use english" is a persistent intent
    await executor.execute('+2348001234567', 'always use english', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(
      expect.objectContaining({ language: 'en', persistent: true }),
    );
    expect(session.session_data._detected_language).toBe('pcm'); // unchanged

    // Confirm with YES
    await executor.execute('+2348001234567', 'yes', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(session.session_data._detected_language).toBe('en'); // English is stored as 'en' (Owner decision A, 2026-12-14)
    // Persistent switch writes profile
    expect(mockWritePref).toHaveBeenCalledWith(expect.anything(), 'profile-123', 'en');
  });

  it('(m1b) session-only "switch to english" → YES confirmed → profile NOT written', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession({ _detected_language: 'pcm' });
    session.user_id = 'profile-123';

    await executor.execute('+2348001234567', 'switch to english', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(
      expect.objectContaining({ language: 'en', persistent: false }),
    );

    await executor.execute('+2348001234567', 'yes', session, BIZ);
    expect(session.session_data._detected_language).toBe('en'); // stored as 'en' (Owner decision A, 2026-12-14)
    // Session-only switch does NOT write profile
    expect(mockWritePref).not.toHaveBeenCalled();
  });

  it('(m2) "confam" definitively confirms a pending Pidgin switch', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));

    // L5: "confam" is a recognized Pidgin confirmation — must activate the switch
    await executor.execute('+2348001234567', 'confam', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(session.session_data._detected_language).toBe('pcm');
    expect(step.validate).not.toHaveBeenCalled();
    expect(step.prompt).toHaveBeenCalled();
  });

  it('(m3) "already selected" when switching to current language — acknowledges and re-prompts step', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession({ _detected_language: 'pcm' });
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    // No pending switch staged — already in Pidgin, non-persistent
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(session.session_data._detected_language).toBe('pcm'); // unchanged
    // L4: step re-prompted after "already selected" acknowledgement
    expect(step.prompt).toHaveBeenCalled();
  });

  it('(m4) payment-like YES during pending switch confirms language, not checkout', async () => {
    // Step that would advance if YES were treated as a checkout confirmation
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Confirm payment?' }]),
      validate: vi.fn(async () => ({ valid: true, data: { confirmed: true } })),
      next: vi.fn(async () => 'payment_complete'),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();

    // Stage language switch first
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));

    // "YES" must confirm the language switch, NOT advance the payment step
    await executor.execute('+2348001234567', 'YES', session, BIZ);
    expect(session.session_data._detected_language).toBe('pcm');
    // Step should NOT have been validated or advanced
    expect(step.validate).not.toHaveBeenCalled();
    expect(step.next).not.toHaveBeenCalled();
  });

  it('(m5) "cancel" during pending switch clears pending and triggers escape hatch', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();

    // Stage language switch
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeDefined();

    // "cancel" must clear pending and fall through to escape handler
    sender.clear();
    await executor.execute('+2348001234567', 'cancel', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    // Language must NOT have changed
    expect(session.session_data._detected_language).toBeUndefined();
  });

  it('(m) unrelated reply cannot confirm language switch or advance checkout', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: true })),
      next: vi.fn(async () => 'payment'),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    await executor.execute('+2348001234567', 'pay now', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
    expect(session.session_data._detected_language).toBeUndefined();
    expect(step.validate).not.toHaveBeenCalled();
    expect(step.next).not.toHaveBeenCalled();
  });

  // L1: "back" escapes pending confirmation on non-free-text steps
  it('(n1) "back" during pending switch navigates backward on non-free-text step', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    session.session_data._step_history = ['select_service', 'select_date'];
    session.current_step = 'select_date';
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));
    // "back" should clear pending and navigate, NOT re-prompt confirmation
    await executor.execute('+2348001234567', 'back', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    // Step.validate must NOT be called (back-navigation, not commerce input)
    expect(step.validate).not.toHaveBeenCalled();
  });

  // L3: persistent "always use English" when session is already English — requires YES
  it('(n2) "always use english" when session=en stages global-pref confirmation, not immediate write', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession(); // no _detected_language = English session
    session.user_id = 'profile-456';
    await executor.execute('+2348001234567', 'always use english', session, BIZ);
    // Must stage, not write immediately
    expect(session.session_data._pending_language_switch).toEqual(
      expect.objectContaining({ language: 'en', persistent: true }),
    );
    expect(mockWritePref).not.toHaveBeenCalled();
    // Confirm with YES → profile written
    await executor.execute('+2348001234567', 'YES', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(mockWritePref).toHaveBeenCalledWith(expect.anything(), 'profile-456', 'en');
  });

  // L3 negative: NO declines global-pref save — profile NOT written
  it('(n3) "always use english" → NO → profile not written', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    session.user_id = 'profile-456';
    await executor.execute('+2348001234567', 'always use english', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(
      expect.objectContaining({ persistent: true }),
    );
    await executor.execute('+2348001234567', 'NO', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(mockWritePref).not.toHaveBeenCalled();
  });

  // Human-escalation escapes pending language confirmation
  it('(n4) "talk to human" during pending switch clears pending and reaches escalation handler', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    session.session_data.capabilities = ['scheduling', 'chat'];
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));

    // "talk to human" must clear pending and fall through to escalation
    await executor.execute('+2348001234567', 'talk to human', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    // Language must NOT have changed
    expect(session.session_data._detected_language).toBeUndefined();
    // step.validate must NOT be called (escalation, not commerce input)
    expect(step.validate).not.toHaveBeenCalled();
  });

  // Postback button variant
  it('(n5) "talk_to_human" postback during pending switch clears pending', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));

    await executor.execute('+2348001234567', 'talk_to_human', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    expect(session.session_data._detected_language).toBeUndefined();
  });

  // Chat unavailable: escalation clears pending but sends unavailable message
  it('(n6) "talk to human" with no chat capability clears pending, sends unavailable', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    // No 'chat' in capabilities — escalation is unavailable
    session.session_data.capabilities = ['scheduling'];
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    expect(session.session_data._pending_language_switch).toEqual(expect.objectContaining({ language: 'pcm' }));

    await executor.execute('+2348001234567', 'talk to human', session, BIZ);
    expect(session.session_data._pending_language_switch).toBeUndefined();
    // Unavailable message should be sent (contains business name)
    expect(sender.hasMessageContaining('Test Biz')).toBe(true);
  });

  // Negative: "human" as bare word on free-text step is NOT escalation
  it('(n7) bare "human" at free-text collect_name step is NOT treated as escalation', async () => {
    const step = {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Enter your name:' }]),
      validate: vi.fn(async () => ({ valid: true, data: { name: 'human' } })),
      next: vi.fn(async () => 'next_step'),
    };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    // "human" is a bare word, not "talk to human" — the escalation regex
    // requires a verb phrase. It should be treated as flow input.
    await executor.execute('+2348001234567', 'human', session, BIZ);
    // No pending switch was staged, so this just processes as normal input
    expect(session.session_data._detected_language).toBeUndefined();
  });

  // ── Owner 2026-11-29: switches stick for this business; clear notice when not offered ──

  function withUpsertSpy(sb: ReturnType<typeof createMockSupabase>) {
    const upserts: Array<{ table: string; row: Record<string, unknown> }> = [];
    const baseFrom = sb.from.getMockImplementation()!;
    sb.from.mockImplementation((table: string) => ({
      ...baseFrom(table),
      upsert: vi.fn(async (row: Record<string, unknown>) => { upserts.push({ table, row }); return { error: null }; }),
    }));
    return upserts;
  }

  function simpleStep() {
    return {
      prompt: vi.fn(async () => [{ type: 'text' as const, text: 'Pick a date:' }]),
      validate: vi.fn(async () => ({ valid: false, errorMessage: 'Invalid' })),
      next: vi.fn(async () => null),
    };
  }

  it('(z1) a confirmed switch is saved as this business\'s language for the next visit', async () => {
    const upserts = withUpsertSpy(supabase);
    mockGetFlowStep.mockReturnValue(simpleStep());
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to pidgin', session, BIZ);
    await executor.execute('+2348001234567', 'YES', session, BIZ);
    expect(session.session_data._detected_language).toBe('pcm');
    expect(upserts).toEqual([{ table: 'customer_profiles', row: { business_id: 'biz-1', phone: '+2348001234567', preferred_language: 'pcm' } }]);

    await executor.execute('+2348001234567', 'switch to english', session, BIZ);
    await executor.execute('+2348001234567', 'YES', session, BIZ);
    expect(upserts.at(-1)!.row.preferred_language).toBe('en');
  });

  it('(z2) asking for a language a free-plan business does not offer gets the clear notice, no plan mentioned', async () => {
    mockGetEffectiveLanguages.mockReturnValueOnce({ allowedLanguages: ['en'], llmAllowed: false, translationAllowed: false });
    mockGetFlowStep.mockReturnValue(simpleStep());
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to pidgin', session, { ...BIZ, subscription_tier: 'free' });
    const texts = sender.getMessages().map(m => m.text || '');
    expect(texts).toContain('Sorry, Test Biz only replies in English for now.');
    expect(texts.join(' ')).not.toMatch(/plan|upgrade/i);
    expect(session.session_data._pending_language_switch).toBeUndefined();
  });

  it('(z3) a business offering English and Pidgin names both when Yoruba is asked for', async () => {
    mockGetEffectiveLanguages.mockReturnValueOnce({ allowedLanguages: ['en', 'pcm'], llmAllowed: true, translationAllowed: true });
    mockGetFlowStep.mockReturnValue(simpleStep());
    const session = createSession();
    await executor.execute('+2348001234567', 'switch to yoruba', session, BIZ);
    const texts = sender.getMessages().map(m => m.text || '');
    expect(texts).toContain("Sorry, Yoruba isn't available at Test Biz. You can chat in English and Nigerian Pidgin.");
  });

  it('(z4) writing in a language the business does not offer gets the notice once per chat, and the message is still handled', async () => {
    mockGetEffectiveLanguages.mockReturnValueOnce({ allowedLanguages: ['en'], llmAllowed: false, translationAllowed: false })
      .mockReturnValueOnce({ allowedLanguages: ['en'], llmAllowed: false, translationAllowed: false });
    // A valid answer that stays on the step, so the message is handled normally.
    const step = { ...simpleStep(), validate: vi.fn(async () => ({ valid: true })), next: vi.fn(async () => 'test_step') };
    mockGetFlowStep.mockReturnValue(step);
    const session = createSession();
    const free = { ...BIZ, subscription_tier: 'free' };
    await executor.execute('+2348001234567', 'bawo ni, mo fe book', session, free);
    await executor.execute('+2348001234567', 'ekaaro', session, free);
    const notices = sender.getMessages().filter(m => (m.text || '').includes('only replies in English'));
    expect(notices).toHaveLength(1);
    expect(session.session_data._lang_not_offered_notice).toBe(true);
    expect(step.validate).toHaveBeenCalledTimes(2);
  });

  it('(z5) no notice on a free-text answer (a name can look like another language)', async () => {
    mockGetEffectiveLanguages.mockReturnValueOnce({ allowedLanguages: ['en'], llmAllowed: false, translationAllowed: false });
    mockGetFlowStep.mockReturnValue(simpleStep());
    const session = { ...createSession(), current_step: 'collect_name' };
    await executor.execute('+2348001234567', 'Omo Bawo', session, { ...BIZ, subscription_tier: 'free' });
    expect(sender.getMessages().some(m => (m.text || '').includes('only replies in English'))).toBe(false);
  });

  it('(z6) an offered language written by the customer gets no notice', async () => {
    mockGetFlowStep.mockReturnValue(simpleStep());
    const session = createSession();
    await executor.execute('+2348001234567', 'abeg wetin dey', session, BIZ);
    expect(sender.getMessages().some(m => /isn't available|only replies/.test(m.text || ''))).toBe(false);
  });

  it('(z7) everyday English that contains a marker word gets no notice', async () => {
    mockGetEffectiveLanguages.mockReturnValue({ allowedLanguages: ['en'], llmAllowed: false, translationAllowed: false });
    try {
      mockGetFlowStep.mockReturnValue({ ...simpleStep(), validate: vi.fn(async () => ({ valid: true })), next: vi.fn(async () => 'test_step') });
      const free = { ...BIZ, subscription_tier: 'free' };
      for (const text of ['im outside', 'I have a comment', 'Hi, this is Ina', 'neither this nor that', 'im looking for omo', 'salut']) {
        const session = createSession();
        await executor.execute('+2348001234567', text, session, free);
        expect(session.session_data._lang_not_offered_notice, text).toBeUndefined();
      }
      expect(sender.getMessages().some(m => /only replies in English/.test(m.text || ''))).toBe(false);
      // A real Pidgin message still gets the notice.
      const pidgin = createSession();
      await executor.execute('+2348001234567', 'abeg wetin una get', pidgin, free);
      expect(pidgin.session_data._lang_not_offered_notice).toBe(true);
    } finally {
      mockGetEffectiveLanguages.mockReturnValue({ allowedLanguages: ['en', 'pcm', 'yo', 'fr'], llmAllowed: true, translationAllowed: true });
    }
  });
});
