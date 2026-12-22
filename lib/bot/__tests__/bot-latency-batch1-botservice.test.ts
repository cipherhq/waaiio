/**
 * Bot latency Batch 1 (Owner request 2026-11-19) — same replies through the
 * real message entry point, with fewer database round trips.
 *
 * Each scenario runs BotService.handleMessage() the way the Meta webhook does
 * (pre-resolved business, suspension already gated) against a recording
 * Supabase mock, and checks:
 * - the customer receives exactly the replies recorded from the code before
 *   this change (bot-latency-batch1.golden.json, recorded at 6a94fabc8);
 * - the removed round trips are gone (dead businesses lookup, second
 *   suspension read, second pending-STOP read, repeated ai_conversation_config).
 *
 * Timing evidence: BOT_LATENCY_DELAY_MS=40 adds a fixed delay to every database
 * call (the staging median round trip); BOT_LATENCY_OUT=<file> saves each scenario's duration.
 * BOT_LATENCY_RECORD=1 rewrites the golden file (used once, on the old code).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const llmSpy = vi.fn();
vi.mock('@/lib/bot/llm-intent', () => ({ classifyWithLLM: (...args: unknown[]) => llmSpy(...args) }));
vi.mock('@/lib/posthog/flags', () => ({
  isFeatureEnabledServer: vi.fn().mockResolvedValue(true),
  FLAGS: { LLM_INTENT_ENABLED: 'llm-intent-enabled', BOT_TRANSLATION_ENABLED: 'bot-translation-enabled' },
}));
vi.mock('@/lib/trial-status', () => ({
  resolveLimitTier: vi.fn(async (_s: unknown, _b: unknown, t?: string | null) => (t === 'growth' || t === 'business' ? t : 'free')),
  resolveTrialCredit: vi.fn().mockResolvedValue(false),
  resolveTrialStatus: vi.fn().mockResolvedValue(false),
  resolveFeatureTrialEndsAt: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 10 }),
  checkRateLimit: vi.fn(() => ({ allowed: true, remaining: 10 })),
}));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(), getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true), getDialingCodeMap: vi.fn().mockReturnValue({}) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 30 }), getPlatformSettingsSync: vi.fn(()=>({customer_repeat_message_limit:3,abuse_cooldown_soft_minutes:5})) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/bot/translate', () => ({
  translateBotResponse: vi.fn(async (text: string) => text),
  detectLanguage: vi.fn(async () => 'en'),
  getLanguageName: vi.fn(() => 'English'),
}));
vi.mock('@/lib/bot/keyword-service', async importOriginal => ({
  ...await importOriginal<typeof import('../keyword-service')>(),
  loadBotCustomConfig: vi.fn().mockResolvedValue({ welcome_buttons: [], quick_replies: [], default_reply: null }),
  matchQuickReply: vi.fn(() => null),
  loadUnifiedKeywords: vi.fn().mockResolvedValue([]),
  matchUnifiedKeyword: vi.fn(() => null),
}));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn().mockResolvedValue(undefined) }));

import { BotService } from '../bot.service';
import { loadUnifiedKeywords, matchUnifiedKeyword, type UnifiedKeyword } from '../keyword-service';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { translateBotResponse } from '@/lib/bot/translate';
import { type SharedVoiceSelection, type SharedVoiceDelivery, VOICE_FAILURE_TEXT } from '../dedicated-voice';
import { handleEscapeHatch } from '../handlers/escape-hatches';
import type { BotContext, BotSession } from '../bot-types';
import { createCaptureSender } from './bot-harness';

const PHONE = '2348011112222';
const BIZ = 'biz-latency-b1';
const PNID = 'pnid-dedicated-1';
const DELAY_MS = Number(process.env.BOT_LATENCY_DELAY_MS || 0);
const GOLDEN = path.join(__dirname, 'bot-latency-batch1.golden.json');
const RECORD = process.env.BOT_LATENCY_RECORD === '1';

const NO_RESULT = {
  flow: null, entities: { serviceKeywords: [], date: null, timePreference: null, quantity: null },
  confidence: 0, language: 'en', semanticFamily: null, requestedAction: null,
};

const business = {
  id: BIZ, name: 'Latency Salon', slug: 'latency-salon', status: 'active', subscription_tier: 'growth',
  trial_ends_at: null, category: 'salon', flow_type: 'scheduling', metadata: {}, country_code: 'NG', bot_code: 'LATSALON',
};
const SERVICES = [
  { id: 'svc-1', name: 'Haircut', price: 5000, duration_minutes: 30, max_capacity: 1, is_class: false, class_schedule: null, billing_type: 'one_time', metadata: null },
  { id: 'svc-2', name: 'Braids', price: 15000, duration_minutes: 120, max_capacity: 1, is_class: false, class_schedule: null, billing_type: 'one_time', metadata: null },
];

type Call = { kind: 'from' | 'rpc'; name: string; filters: string[]; payload?: Record<string, unknown>; args?: Record<string, unknown> };

const delay = () => (DELAY_MS > 0 ? new Promise(r => setTimeout(r, DELAY_MS)) : Promise.resolve());

function createDb(session: Record<string, unknown> | null, channelType: 'dedicated' | 'shared' = 'dedicated', options: { businessId?: string; chatOnly?: boolean; languages?: string[]; strictServiceLookup?: boolean; sharedBinding?: boolean; sharedCheck?: () => boolean; onSessionCas?: (args:Record<string,unknown>)=>void; commerce?: 'ordering' | 'reservation'; launchSubscriber?: boolean; verifiedPlatformIngress?: boolean } = {}) {
  const calls: Call[] = [];
  const shop = { ...business, id: options.businessId ?? BIZ,
    category: options.commerce === 'ordering' ? 'restaurant' : options.commerce === 'reservation' ? 'shortlet' : business.category,
    flow_type: options.chatOnly ? 'chat' : options.commerce ?? business.flow_type };
  function rowsFor(table: string): unknown {
    if (table === 'businesses') return shop;
    if (table === 'business_capabilities') return options.chatOnly ? [{ capability: 'chat', is_enabled: true, sort_order: 0 }] : [{ capability: options.commerce ?? 'scheduling', is_enabled: true, sort_order: 0 }, { capability: 'chat', is_enabled: true, sort_order: 1 }];
    if (table === 'platform_settings') return { value: false };
    if (table === 'launch_subscribers' && options.launchSubscriber) return {id:'platform-subscriber'};
    if (table === 'services') return SERVICES;
    if (table === 'whatsapp_channels') {
      return channelType === 'shared'
        ? { id: 'ch-shared', business_id: null, country_code: 'NG', channel_type: 'shared',
          ...(options.verifiedPlatformIngress ? { phone_number_id: PNID, waba_id: 'waba-shared', provider: 'meta_cloud', is_active: true, connection_status: 'active' } : {}) }
        : { id: 'ch-1', business_id: shop.id, country_code: 'NG', channel_type: 'dedicated' };
    }
    if (table === 'ai_conversation_config') return { enabled_languages: options.languages ?? ['en'] };
    return null;
  }
  function chain(table: string) {
    const call: Call = { kind: 'from', name: table, filters: [] };
    calls.push(call);
    const c: Record<string, any> = {};
    let selectedServiceId: unknown;
    for (const m of ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'or', 'in', 'is', 'not', 'ilike', 'like', 'gte', 'lte', 'gt', 'lt', 'order', 'limit', 'range', 'filter', 'match', 'contains']) {
      c[m] = vi.fn((...args: unknown[]) => { call.filters.push(`${m}:${String(args[0])}`); if (m === 'eq' && args[0] === 'id') selectedServiceId = args[1]; return c; });
    }
    // An insert/upsert returns the row it wrote (new sessions keep their data).
    let written: Record<string, unknown> | null = null;
    for (const m of ['insert', 'upsert']) {
      c[m] = vi.fn((row: Record<string, unknown>) => { call.filters.push(`${m}:`); call.payload = Array.isArray(row) ? row[0] : row; written = { id: `${table}-new`, version: 0, ...call.payload }; return c; });
    }
    const data = rowsFor(table);
    const first = () => options.strictServiceLookup && table === 'services' && selectedServiceId !== undefined
      ? SERVICES.find(service => service.id === selectedServiceId) ?? null
      : Array.isArray(data) ? data[0] ?? null : data;
    c.single = vi.fn(async () => {
      await delay();
      // As PostgREST answers in production: businesses has no whatsapp_phone_number_id column.
      if (call.filters.includes('eq:whatsapp_phone_number_id')) return { data: null, error: { code: '42703', message: 'column businesses.whatsapp_phone_number_id does not exist' } };
      return { data: written ?? first(), error: null };
    });
    c.maybeSingle = vi.fn(async () => { await delay(); return { data: written ?? first(), error: null }; });
    c.then = (ok: any, bad: any) => delay().then(() => ({ data: table === 'messaging_opt_outs' && written ? [written] : Array.isArray(data) ? data : (data ? [data] : []), count: Array.isArray(data) ? data.length : 0, error: null })).then(ok, bad);
    return c;
  }
  const client = {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async (name: string, args?: Record<string, unknown>) => {
      calls.push({ kind: 'rpc', name, filters: [], args });
      await delay();
      if (name === 'update_session_cas') {
        options.onSessionCas?.(args ?? {});
        return { data: { success: true, version: options.sharedBinding ? Number(args?.p_expected_version ?? 0)+1 : 1 }, error: null };
      }
      if (name === 'get_shared_conversation' && options.sharedBinding) return {data:{version:4,business_id:session?.business_id??null,session,moved:false},error:null};
      if (name === 'get_shared_conversation' && options.verifiedPlatformIngress) return {data:{version:0,business_id:null,session:null,moved:false},error:null};
      if (name === 'check_shared_voice_dispatch') return {data:options.sharedCheck?.() ?? true,error:null};
      if (name === 'escalate_shared_voice') return {data:{success:true,outcome:'created',conversation_id:'shared-chat',session_version:Number(args?.p_session_version??0)+1},error:null};
      if (name === 'get_bot_context') {
        return { data: session
          ? { has_session: true, ambiguous: false, session, business: shop, capabilities: null, capability_overrides: null }
          : { has_session: false, business: shop, capabilities: null, capability_overrides: null }, error: null };
      }
      if (name === 'record_customer_inbound') return { data: { ignore: false }, error: null };
      return { data: null, error: null };
    }),
    storage: { from: vi.fn(() => ({ upload: vi.fn().mockResolvedValue({ error: null }), createSignedUrl: vi.fn(), getPublicUrl: vi.fn() })) },
  };
  return { calls, client: client as any };
}

function sessionAt(step: string, extra: Record<string, unknown> = {}) {
  return {
    id: 'sess-b1', whatsapp_number: PHONE, user_id: 'u1', business_id: BIZ, current_step: step,
    session_data: { capabilities: ['scheduling', 'chat'], business_id: BIZ, business_name: 'Latency Salon', business_category: 'salon', ...extra },
    is_active: true, expires_at: new Date(Date.now() + 86400000).toISOString(), version: 0,
  };
}

function makeBot(db: ReturnType<typeof createDb>, sender: ReturnType<typeof createCaptureSender>, dedicatedVoice = false, businessId = BIZ, sharedVoice = false, getAlias?: () => Promise<string | null>, verifiedPlatformIngress = false) {
  const standalone = {
    loadWhatsAppConfigBundle: vi.fn().mockResolvedValue({ templates: { greeting: 'Welcome!' }, welcome_buttons: [], auto_reply_enabled: false, business_hours: null, alias: null }),
    checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true, isWhitelabel: false }),
    fillTemplate: vi.fn((t: string) => t),
    getBotAlias: getAlias ?? vi.fn().mockResolvedValue(null),
  } as any;
  const intelligence = {
    isTimedOut: vi.fn(() => ({ timedOut: false, remaining: 0 })), containsProfanity: vi.fn(() => false),
    recordProfanity: vi.fn(() => ({ timeout: false, warn: false })), resetAbuse: vi.fn(),
    getHelpText: vi.fn(() => 'Help'), getPersonaGreeting: vi.fn(() => 'Hi'), getContextualHelp: vi.fn(() => 'Help'),
  } as any;
  const bot = new BotService(db.client, sender, standalone, intelligence, undefined, dedicatedVoice ? { id: 'ch-1', channel_type: 'dedicated', business_id: businessId }
    : sharedVoice || verifiedPlatformIngress ? { id: 'ch-shared', channel_type: 'shared', business_id: null,
      ...(verifiedPlatformIngress ? { phone_number_id: PNID, waba_id: 'waba-shared' } : {}) } : null);
  // The webhook gates suspension before handleMessage (the old code has no marker).
  (bot as unknown as { markSuspensionGated?: () => void }).markSuspensionGated?.();
  return bot;
}

type Scenario = { name: string; session: Record<string, unknown> | null; text: string; type: string; pre: string | undefined; channel?: 'shared' };

const SCENARIOS: Scenario[] = [
  { name: 'menu tap at select_capability', session: sessionAt('select_capability'), text: 'cap_scheduling', type: 'list', pre: BIZ },
  { name: 'number tap at select_capability', session: sessionAt('select_capability'), text: '1', type: 'text', pre: BIZ },
  { name: 'typed answer at collect_name', session: sessionAt('collect_name', { active_capability: 'scheduling', service_id: 'svc-1' }), text: 'John Doe', type: 'text', pre: BIZ },
  { name: 'free text at select_service', session: sessionAt('select_service', { active_capability: 'scheduling' }), text: 'I want braids please', type: 'text', pre: BIZ },
  // A shared number: the webhook supplies no business and the channel row is shared.
  { name: 'shared number, unknown business', session: null, text: 'hello there', type: 'text', pre: undefined, channel: 'shared' },
];

function replyOf(sender: ReturnType<typeof createCaptureSender>) {
  return sender.getMessages().map(m => JSON.parse(JSON.stringify(m)));
}

const golden: Record<string, unknown> = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
const recorded: Record<string, unknown> = {};
const timings: Record<string, { ms: number; dbCalls: number }> = {};

beforeEach(() => {
  llmSpy.mockReset();
  llmSpy.mockResolvedValue(NO_RESULT);
  // Date lists depend on today: fix the clock (timers stay real for the delay).
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-18T10:00:00Z'));
});

afterAll(() => {
  vi.useRealTimers();
  if (RECORD) fs.writeFileSync(GOLDEN, JSON.stringify(recorded, null, 2) + '\n');
  if (DELAY_MS > 0 && process.env.BOT_LATENCY_OUT) fs.writeFileSync(process.env.BOT_LATENCY_OUT, JSON.stringify({ delayMs: DELAY_MS, timings }) + '\n');
});

describe('Batch 1: identical replies through BotService.handleMessage', () => {
  it.each(SCENARIOS)('$name', async (sc) => {
    const verifiedPlatformIngress = sc.channel === 'shared';
    const db = createDb(sc.session, sc.channel, { verifiedPlatformIngress });
    const sender = createCaptureSender();
    if (verifiedPlatformIngress) {
      sender.enterPlatformDiscovery = vi.fn();
      sender.sendPlatformText = sender.sendText;
    }
    const t0 = performance.now();
    await makeBot(db, sender, false, BIZ, false, undefined, verifiedPlatformIngress).handleMessage(
      PHONE, sc.text, sc.type, PNID, sc.pre, undefined, verifiedPlatformIngress ? 'wamid.synthetic-platform' : undefined);
    timings[sc.name] = { ms: Math.round(performance.now() - t0), dbCalls: db.calls.length };
    const replies = replyOf(sender);
    recorded[sc.name] = replies;
    expect(replies.length).toBeGreaterThan(0);
    if (!RECORD) expect(replies).toEqual(golden[sc.name]);
    if (verifiedPlatformIngress) expect(sender.enterPlatformDiscovery).toHaveBeenCalled();

    if (RECORD) return;
    // The webhook already gated suspension: no second read.
    expect(db.calls.filter(c => c.name === 'customer_suspensions')).toHaveLength(0);
    // businesses has no whatsapp_phone_number_id column: never queried.
    expect(db.calls.some(c => c.filters.includes('eq:whatsapp_phone_number_id'))).toBe(false);
    // ai_conversation_config: at most one languages read and one config read.
    expect(db.calls.filter(c => c.name === 'ai_conversation_config').length).toBeLessThanOrEqual(2);
  });

  it('number tap: the pending-STOP session read happens once, not twice', async () => {
    if (RECORD) return;
    const db = createDb(sessionAt('select_capability'));
    await makeBot(db, createCaptureSender()).handleMessage(PHONE, '1', 'text', PNID, BIZ);
    const pendingStopReads = db.calls.filter(c => c.name === 'bot_sessions' && c.filters.includes('eq:current_step'));
    expect(pendingStopReads).toHaveLength(1);
  });

  it('without the webhook marker the suspension gate still runs (other entries)', async () => {
    if (RECORD) return;
    const db = createDb(sessionAt('select_capability'));
    const standalone = { loadWhatsAppConfigBundle: vi.fn().mockResolvedValue({ templates: {}, welcome_buttons: [] }), checkTierLimitsFromBusiness: vi.fn().mockResolvedValue({ allowed: true }), fillTemplate: vi.fn((t: string) => t), getBotAlias: vi.fn().mockResolvedValue(null) } as any;
    const intelligence = { isTimedOut: vi.fn(() => ({ timedOut: false, remaining: 0 })), containsProfanity: vi.fn(() => false), recordProfanity: vi.fn(() => ({})), resetAbuse: vi.fn(), getHelpText: vi.fn(() => 'Help'), getPersonaGreeting: vi.fn(() => 'Hi'), getContextualHelp: vi.fn(() => 'Help') } as any;
    await new BotService(db.client, createCaptureSender(), standalone, intelligence).handleMessage(PHONE, 'cap_scheduling', 'list', PNID, BIZ);
    expect(db.calls.filter(c => c.name === 'customer_suspensions')).toHaveLength(1);
  });
});


describe('dedicated voice uses current typed commerce journey (#1414)', () => {
  it.each([
    [null, 0.9], [null, 0.2], ['select_service', 0.9], ['select_service', 0.2],
  ] as const)('AI classification at %s (confidence %s) records typed input but never voice content', async (step, confidence) => {
    const transcript = 'lavender arrangement please';
    const entities = { ...NO_RESULT.entities, serviceKeywords: ['lavender arrangement'] };
    const state = () => step ? sessionAt(step, { active_capability: 'scheduling' }) : null;
    for (const voice of [false, true]) {
      llmSpy.mockClear();
      llmSpy.mockResolvedValue({ ...NO_RESULT, confidence, entities, flow: 'booking', semanticFamily: 'service_time_booking', requestedAction: 'create_new' });
      const db = createDb(state());
      const bot = makeBot(db, createCaptureSender(), voice);
      if (voice) bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: step ? 'sess-b1' : null,
        sessionVersion: step ? 0 : null, currentStep: step, chatOnly: false, text: transcript, guidance: VOICE_FAILURE_TEXT, media: null }));
      await bot.handleMessage(PHONE, voice ? '' : transcript, voice ? 'audio' : 'text', PNID, BIZ, undefined, 'voice-fixture');
      expect(llmSpy).toHaveBeenCalledWith(...(voice ? [transcript, 'salon', true] : [transcript, 'salon']));
      expect(db.calls.some(c => c.name === 'increment_ai_usage')).toBe(true);
      const classifications = db.calls.filter(c => c.name === 'llm_classifications');
      if (voice) expect(classifications).toEqual([]);
      else expect(classifications.some(c => c.payload?.user_message === transcript && c.payload?.confidence === confidence
        && JSON.stringify(c.payload.entities) === JSON.stringify(entities))).toBe(true);
    }
  });

  it('confident deterministic intent skips the classification log only for verified audio', async () => {
    const { parseSmartIntentHybrid } = await import('../smart-intent');
    const transcript = 'book a haircut tomorrow';
    for (const voice of [false, true]) {
      llmSpy.mockClear();
      const db = createDb(null);
      const result = await parseSmartIntentHybrid(transcript, 'salon', db.client, BIZ, undefined, 'growth', { verifiedVoiceTranscript: voice });
      expect(result.intent).toBe('booking');
      expect(result.serviceKeywords.length).toBeGreaterThan(0);
      expect(llmSpy).not.toHaveBeenCalled();
      const classifications = db.calls.filter(c => c.name === 'llm_classifications');
      if (voice) expect(classifications).toEqual([]);
      else expect(classifications[0]?.payload).toMatchObject({ user_message: transcript, llm_used: false });
    }
  });

  it('mixed-capability shop selects human chat, then stores the next audio privately', async () => {
    const biz = '00000000-0000-4000-a000-000000000001';
    const initial = sessionAt('select_capability', { business_id: biz });
    initial.business_id = biz;
    const selected = createDb(initial, 'dedicated', { businessId: biz });
    await makeBot(selected, createCaptureSender(), false, biz).handleMessage(PHONE, 'cap_chat', 'button', PNID, biz);
    const chatWrite = selected.calls.find(c => c.name === 'update_session_cas' && c.args?.p_current_step === 'chat_start');
    expect(chatWrite?.args).toMatchObject({p_session_id: initial.id, p_current_step: 'chat_start'});
    const next = { ...initial, current_step: 'chat_start', session_data: chatWrite!.args!.p_session_data as typeof initial.session_data, version: 1 };
    const db = createDb(next, 'dedicated', { businessId: biz });
    const bot = makeBot(db, createCaptureSender(), true, biz);
    const transcript = 'Please cancel my order';
    bot.setDedicatedVoiceLoader(async () => ({businessId:biz,channelId:'ch-1',sessionId:next.id,sessionVersion:next.version,currentStep:next.current_step,
      chatOnly:false,text:transcript,guidance:VOICE_FAILURE_TEXT,media:{buffer:Buffer.from([1,2,3]),mimeType:'audio/ogg'}}));
    await bot.handleMessage(PHONE,'','audio',PNID,biz,undefined,'voice-fixture');
    const recorded = db.calls.find(c=>c.name==='chat_messages'&&c.payload)?.payload;
    expect(recorded).toMatchObject({business_id:biz,message_text:transcript,media_type:'audio'});
    expect(typeof recorded?.media_url === 'string' && recorded.media_url.startsWith(`${biz}/chat-audio/voice-inbound-`)).toBe(true);
    expect(db.calls.some(c=>c.name==='llm_classifications'||c.name.startsWith('cancel_pending_')||c.name==='deactivate_session_atomic')).toBe(false);
  });

  it.each([
    ['select_service', 'I want braids please'],
    ['collect_name', 'John Doe'],
  ])('the actual %s flow replies equivalently for voice and typed input', async (step, text) => {
    const state = () => sessionAt(step, { active_capability: 'scheduling', service_id: 'svc-1' });
    const typed = createCaptureSender();
    await makeBot(createDb(state()), typed).handleMessage(PHONE, text, 'text', PNID, BIZ);
    const audio = createCaptureSender();
    const voiceBot = makeBot(createDb(state()), audio, true);
    voiceBot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'sess-b1', sessionVersion: 0,
      currentStep: step, chatOnly: false, text, guidance: 'type please', media: null }));
    await voiceBot.handleMessage(PHONE, '', 'audio', PNID, BIZ, undefined, 'voice-fixture');
    expect(replyOf(audio).length).toBeGreaterThan(0);
    expect(replyOf(audio)).toEqual(replyOf(typed));
  });

  it('existing rate denial stops the deferred provider loader before it can run', async () => {
    const sender = createCaptureSender();
    const bot = makeBot(createDb(sessionAt('select_service')), sender, true);
    const loader = vi.fn(async () => null);
    bot.setDedicatedVoiceLoader(loader);
    vi.mocked(checkRateLimitAsync).mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: Date.now() + 60_000 });
    await bot.handleMessage(PHONE, '', 'audio', PNID, BIZ, undefined, 'voice-fixture');
    expect(loader).not.toHaveBeenCalled();
  });

  it.each(['menu', 'show menu', 'fagilé', 'cancelar', 'reiniciar', 'leave'])('blocks voice %s from the real pending-flow cleanup while its typed path stays authorized', async input => {
    const state = () => sessionAt('select_service', { active_capability: 'scheduling', booking_id: 'pending-booking' });
    const typedDb = createDb(state());
    const typedSender = createCaptureSender();
    // Invoke the real canonical typed escape handler, including its existing
    // pending-booking mutation boundary, without unrelated test fixture routing.
    const ctx = { supabase: typedDb.client, messageSender: typedSender,
      intelligence: { resetAbuse: vi.fn() }, flowExecutor: { execute: vi.fn() } } as unknown as BotContext;
    const typed = await handleEscapeHatch(ctx, PHONE, state() as BotSession, input, 'text', PNID, 'select_service',
      async () => {}, async () => {}, async () => {});
    expect(typed.handled).toBe(true);
    expect(typedDb.calls.filter(c => c.name === 'cancel_pending_booking_for_navigation')).toHaveLength(1);
    const voiceDb = createDb(state()); const sender = createCaptureSender();
    const bot = makeBot(voiceDb, sender, true);
    bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'sess-b1', sessionVersion: 0,
      currentStep: 'select_service', chatOnly: false, text: input, guidance: 'type please', media: null }));
    await bot.handleMessage(PHONE, '', 'audio', PNID, BIZ, undefined, 'voice-fixture');
    expect(voiceDb.calls.some(c => c.name.startsWith('cancel_pending_') || c.name === 'deactivate_session_atomic')).toBe(false);
    expect(sender.hasMessageContaining('Please type your answer')).toBe(true);
  });

  it('a known-session failed note uses existing localized feedback', async () => {
    const state = sessionAt('select_service', { active_capability: 'scheduling', _detected_language: 'fr' });
    const sender = createCaptureSender(); const db = createDb(state, 'dedicated', { languages: ['en', 'fr'] });
    const bot = makeBot(db, sender, true);
    const translated = 'Désolé, veuillez taper votre message.';
    const translator = vi.mocked(translateBotResponse);
    translator.mockClear(); translator.mockResolvedValueOnce(translated);
    bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'sess-b1', sessionVersion: 0,
      currentStep: 'select_service', chatOnly: false, text: null, guidance: VOICE_FAILURE_TEXT, media: null }));
    await bot.handleMessage(PHONE, '', 'audio', PNID, BIZ, undefined, 'voice-fixture');
    expect(translator).toHaveBeenCalledWith(VOICE_FAILURE_TEXT, 'fr', expect.any(Object), undefined);
    expect(sender.getTextMessages()).toEqual([translated]);
    expect(db.calls.some(c => c.name.startsWith('cancel_pending_'))).toBe(false);
  });

  it('explicit spoken STOP follows the actual scoped opt-out path, like typed STOP, without cancelling a pending booking', async () => {
    const state = () => sessionAt('select_service', { active_capability: 'scheduling', booking_id: 'pending-booking' });
    for (const voice of [false, true]) {
      const db = createDb(state()); const sender = createCaptureSender(); const bot = makeBot(db, sender, voice);
      if (voice) bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'sess-b1', sessionVersion: 0,
        currentStep: 'select_service', chatOnly: false, text: 'Stop!', guidance: 'type please', media: null }));
      await bot.handleMessage(PHONE, voice ? '' : 'STOP', voice ? 'audio' : 'text', PNID, BIZ, undefined, 'voice-fixture');
      expect(db.calls.find(c => c.name === 'messaging_opt_outs' && c.payload)?.payload).toMatchObject({ business_id: BIZ, channel: 'whatsapp', opt_out_type: 'all' });
      expect(sender.hasMessageContaining('unsubscribed')).toBe(true);
      expect(db.calls.some(c => c.name.startsWith('cancel_pending_') || c.name === 'deactivate_session_atomic')).toBe(false);
    }
  });

  it.each(['verified-voice', 'raw-audio', 'typed'] as const)('pending restart prompt: %s ordinary service name preserves its own provenance', async kind => {
    const db = createDb(sessionAt('select_service', { active_capability: 'scheduling', _restart_pending: true }), 'dedicated', { strictServiceLookup: true });
    const sender = createCaptureSender();
    const bot = makeBot(db, sender, kind === 'verified-voice');
    if (kind === 'verified-voice') bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'sess-b1', sessionVersion: 0,
      currentStep: 'select_service', chatOnly: false, text: 'Braids', guidance: VOICE_FAILURE_TEXT, media: null }));
    await bot.handleMessage(PHONE, kind === 'verified-voice' ? '' : 'Braids', kind === 'typed' ? 'text' : 'audio', PNID, BIZ);
    expect(db.calls.some(c => c.name === 'update_session_cas' && (c.args?.p_session_data as Record<string,unknown> | undefined)?.service_id === 'svc-2')).toBe(kind !== 'raw-audio');
    expect(sender.getMessages().length).toBeGreaterThan(0);
  });

  it('a mixed-language ordinary transcript can select an existing service through the real bot', async () => {
    const db = createDb(sessionAt('select_service', { active_capability: 'scheduling', _detected_language: 'fr' }), 'dedicated', { languages: ['en','fr'], strictServiceLookup: true });
    const sender = createCaptureSender();const bot = makeBot(db,sender,true);
    bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'sess-b1', sessionVersion: 0,
      currentStep: 'select_service', chatOnly: false, text: 'Braids, s’il vous plaît', guidance: 'type please', media: null }));
    await bot.handleMessage(PHONE, '', 'audio', PNID, BIZ, undefined, 'voice-fixture');
    expect(db.calls.some(c => c.name === 'update_session_cas' && (c.args?.p_session_data as Record<string,unknown> | undefined)?.service_id === 'svc-2')).toBe(true);
    expect(sender.getMessages().length).toBeGreaterThan(0);
  });

  it.each(['Please cancel my order','My order history',null])('first voice note to a chat-only shop stays human content (%s)', async text => {
    const biz = '00000000-0000-4000-a000-000000000001';
    const sender = createCaptureSender(), db = createDb(null,'dedicated',{businessId:biz,chatOnly:true});
    const bot = makeBot(db,sender,true,biz);
    bot.setDedicatedVoiceLoader(async () => ({businessId:biz,channelId:'ch-1',sessionId:null,sessionVersion:null,currentStep:null,chatOnly:true,text,guidance:VOICE_FAILURE_TEXT,media:{buffer:Buffer.from([1,2,3]),mimeType:'audio/ogg'}}));
    await bot.handleMessage(PHONE,'','audio',PNID,biz,undefined,'voice-fixture');
    const recorded = db.calls.find(c=>c.name==='chat_messages'&&c.payload)?.payload;
    expect(recorded).toMatchObject({business_id:biz,message_text:text??'[Voice message]',media_type:'audio'});
    expect(typeof recorded?.media_url === 'string' && recorded.media_url.startsWith(`${biz}/chat-audio/voice-inbound-`)).toBe(true);
    expect(db.calls.some(c=>c.name.startsWith('cancel_pending_')||c.name==='deactivate_session_atomic')).toBe(false);
  });

  it('a stale acceptance session never enters another step', async () => {
    const sender = createCaptureSender();
    const bot = makeBot(createDb(sessionAt('select_service')), sender, true);
    bot.setDedicatedVoiceLoader(async () => ({ businessId: BIZ, channelId: 'ch-1', sessionId: 'different-session', sessionVersion: 0,
      currentStep: 'select_service', chatOnly: false, text: 'braids', guidance: 'type please', media: null }));
    await bot.handleMessage(PHONE, '', 'audio', PNID, BIZ, undefined, 'voice-fixture');
    expect(replyOf(sender)).toEqual([]);
  });
});

describe('shared voice retains the actual selected BotService journey (M643)', () => {
  const state = (step: string, extra: Record<string, unknown> = {}) =>
    sessionAt(step,{_inbound_channel_id:'ch-shared',active_capability:'scheduling',service_id:'svc-1',...extra});
  const loadVoice = (step:string,text:string|null,media:SharedVoiceDelivery['media']=null) =>
    vi.fn(async (selection:SharedVoiceSelection):Promise<SharedVoiceDelivery>=>({
      ...selection,channelId:'ch-shared',messageId:'voice-fixture',claimToken:'test-claim',
      currentStep:step,chatOnly:false,text,guidance:VOICE_FAILURE_TEXT,media,
    }));
  it('never loads audio for an unbound customer or a pending null-merchant selection', async()=>{
    for(const session of [null,{...state('directory_results'),business_id:null}]){
      const db=createDb(session,'shared',{sharedBinding:true});const sender=createCaptureSender();
      const bot=makeBot(db,sender,false,BIZ,true);const loader=loadVoice('select_capability','book a haircut');
      bot.setSharedVoiceLoader(loader);await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
      expect(loader).not.toHaveBeenCalled();expect(db.calls.some(c=>c.name==='get_bot_context')).toBe(false);
      expect(replyOf(sender).some(m=>String(JSON.stringify(m)).includes('choose a business'))).toBe(true);
    }
  });
  it('preserves an earlier bound merchant and pending STOP picker, giving neutral typed-selection guidance',async()=>{
    const db=createDb(state('select_service'),'shared',{sharedBinding:true});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    const loader=vi.fn(async()=> 'selection_required' as const);bot.setSharedVoiceLoader(loader);
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(loader).toHaveBeenCalledWith({businessId:BIZ,sessionId:'sess-b1',sessionVersion:0,bindingVersion:4});
    expect(replyOf(sender)).toMatchObject([{type:'text',text:'Please use the options shown to complete your selection, then send your voice note again.'}]);
    expect(db.calls.some(c=>c.name==='update_session_cas'||c.name==='select_shared_conversation'||c.name==='messaging_opt_outs')).toBe(false);
  });
  it.each(['Hi','Hi.','Good morning'])('spoken greeting %s cannot be stored as a customer name or restart the shared session',async text=>{
    const db=createDb(state('collect_name'),'shared',{sharedBinding:true});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('collect_name',text));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(db.calls.some(c=>c.name==='update_session_cas'||c.name==='deactivate_session_atomic'||c.name==='select_shared_conversation')).toBe(false);
    expect(replyOf(sender).some(m=>JSON.stringify(m).includes('type your answer'))).toBe(true);
  });
  it.each([['select_service','I want braids please'],['collect_name','John Doe']])('routes verified audio through actual %s for the exact shared selected merchant',async(step,text)=>{
    const typed=createCaptureSender();
    await makeBot(createDb(state(step)),typed).handleMessage(PHONE,text,'text',PNID,BIZ);
    const audio=createCaptureSender();const db=createDb(state(step),'shared',{sharedBinding:true,strictServiceLookup:true});
    const bot=makeBot(db,audio,false,BIZ,true);const loader=loadVoice(step,text);bot.setSharedVoiceLoader(loader);
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(loader).toHaveBeenCalledWith({businessId:BIZ,sessionId:'sess-b1',sessionVersion:0,bindingVersion:4});
    expect(replyOf(audio)).toEqual(replyOf(typed));expect(replyOf(audio).length).toBeGreaterThan(0);
    expect(db.calls.filter(c=>c.name==='check_shared_voice_dispatch').length).toBeGreaterThan(1);
    expect(db.calls.some(c=>c.name==='get_bot_context'||c.name==='llm_classifications')).toBe(false);
  });
  const configured = (action:UnifiedKeyword['action_type'],payload:string):UnifiedKeyword => ({
    id:'configured-keyword',keyword:'custom concierge',match_type:'exact',action_type:action,payload,
    priority:100,scope:'business',category:null,business_id:BIZ,campaign_id:null,description:null,
  });
  it.each([['start_flow','{}'],['show_menu','{"message":"greeting"}']] as const)(
    'shared spoken configured %s cannot deactivate or redispatch the selected conversation',async(action,payload)=>{
      const kw=configured(action,payload);
      vi.mocked(loadUnifiedKeywords).mockResolvedValueOnce([kw]);
      vi.mocked(matchUnifiedKeyword).mockReturnValueOnce(kw);
      const db=createDb(state('select_capability'),'shared',{sharedBinding:true});
      const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
      bot.setSharedVoiceLoader(loadVoice('select_capability',kw.keyword));
      await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
      expect(matchUnifiedKeyword).toHaveBeenCalledWith(kw.keyword,[kw]);
      expect(db.calls.some(c=>c.name==='deactivate_session_atomic'||c.name==='select_shared_conversation'||c.name==='get_bot_context')).toBe(false);
      expect(replyOf(sender).some(m=>JSON.stringify(m).includes('type your answer'))).toBe(true);
    });
  it('a shared configured help menu still replies when the exact selected merchant remains current',async()=>{
    const kw=configured('show_menu','{"message":"help"}');
    vi.mocked(loadUnifiedKeywords).mockResolvedValueOnce([kw]);
    vi.mocked(matchUnifiedKeyword).mockReturnValueOnce(kw);
    const db=createDb(state('select_capability'),'shared',{sharedBinding:true});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_capability',kw.keyword));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(replyOf(sender)).toMatchObject([{type:'text',text:'Help'}]);
    expect(db.calls.some(c=>c.name==='deactivate_session_atomic'||c.name==='select_shared_conversation')).toBe(false);
  });
  it('a shared configured help menu suppresses its reply if the selection changes during the alias read',async()=>{
    let current=true;const kw=configured('show_menu','{"message":"help"}');
    vi.mocked(loadUnifiedKeywords).mockResolvedValueOnce([kw]);
    vi.mocked(matchUnifiedKeyword).mockReturnValueOnce(kw);
    const db=createDb(state('select_capability'),'shared',{sharedBinding:true,sharedCheck:()=>current});
    const sender=createCaptureSender();
    const alias=vi.fn(async()=>{await Promise.resolve();current=false;return null;});
    const bot=makeBot(db,sender,false,BIZ,true,alias);
    bot.setSharedVoiceLoader(loadVoice('select_capability',kw.keyword));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(alias).toHaveBeenCalledOnce();expect(current).toBe(false);
    expect(db.calls.some(c=>c.name==='deactivate_session_atomic'||c.name==='select_shared_conversation')).toBe(false);
    expect(replyOf(sender)).toEqual([]);
  });
  it('a changed binding after transcription prevents actual commerce dispatch and session writes',async()=>{
    const db=createDb(state('select_service'),'shared',{sharedBinding:true,sharedCheck:()=>false});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_service','braids'));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(db.calls.some(c=>c.name==='update_session_cas'||c.name==='services'||c.name==='chat_messages')).toBe(false);
    expect(replyOf(sender)).toEqual([]);
  });
  it.each(['menu','cancel','switch other shop','dir_biz_uuid','I have paid','START'])('shared audio %s is never treated as typed navigation or confirmation',async text=>{
    const db=createDb(state('select_service'),'shared',{sharedBinding:true});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_service',text));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(db.calls.some(c=>c.name==='update_session_cas'||c.name==='services'||c.name==='select_shared_conversation'||c.name.startsWith('cancel_pending_'))).toBe(false);
    expect(replyOf(sender).some(m=>JSON.stringify(m).includes('type your answer'))).toBe(true);
  });
  it('a pending language confirmation cannot gain typed authority from shared audio',async()=>{
    const db=createDb(state('select_service',{_pending_language_switch:{language:'fr',persistent:true}}),'shared',{sharedBinding:true});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_service','agreed'));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(db.calls.some(c=>c.name==='update_session_cas'||c.name==='save_business_language')).toBe(false);
    expect(replyOf(sender).some(m=>JSON.stringify(m).includes('type your answer'))).toBe(true);
  });
  it.each([
    ['ordering','select_quantity','current_quantity'],
    ['reservation','select_guests','guests'],
  ] as const)('shared %s advances the actual %s validator within the selected session',async(capability,step,field)=>{
    const selected=state(step,{active_capability:capability,capabilities:[capability,'chat'],
      business_category:capability==='ordering'?'restaurant':'shortlet',
      current_product_id:'local-item',current_product_name:'Local product',current_product_price:2500,current_stock_quantity:3,cart:[]});
    const db=createDb(selected,'shared',{sharedBinding:true,commerce:capability});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice(step,'2'));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    const write=db.calls.find(c=>c.name==='update_session_cas'&&(c.args?.p_session_data as Record<string,unknown>)?.[field]===2);
    expect(write?.args?.p_session_id).toBe(selected.id);
    expect(db.calls.some(c=>c.name==='select_shared_conversation'||c.name==='get_bot_context')).toBe(false);
    expect(replyOf(sender).length).toBeGreaterThan(0);
  });
  it.each([false,true])('spoken STOP stays with the selected shop and preserves platform Option C=%s',async launchSubscriber=>{
    const db=createDb(state('select_service'),'shared',{sharedBinding:true,launchSubscriber});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_service','STOP.'));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    const optout=db.calls.find(c=>c.name==='messaging_opt_outs'&&c.payload?.business_id);
    if (launchSubscriber) {
      expect(optout).toBeUndefined();
      expect(sender.hasButtonWithId('stop_merchant')).toBe(true);expect(sender.hasButtonWithId('stop_platform')).toBe(true);
      const picker=db.calls.find(c=>c.name==='bot_sessions'&&(c.payload?.session_data as Record<string,unknown>)?._pending_stop_choice);
      expect((picker?.payload?.session_data as Record<string,unknown>)._pending_stop_choice).toMatchObject({merchantId:BIZ,channelId:'ch-shared'});
    } else {
      expect(optout?.payload).toMatchObject({business_id:BIZ,phone:'+'+PHONE});
    }
    expect(db.calls.some(c=>c.name==='get_bot_context'||c.name==='select_shared_conversation')).toBe(false);
  });
  it('spoken request to talk to a human enters real BotService/FlowExecutor through the pinned atomic shared handoff',async()=>{
    const db=createDb(state('select_service'),'shared',{sharedBinding:true});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_service','I want to talk to a human'));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    const index=db.calls.findIndex(c=>c.name==='escalate_shared_voice');
    expect(index).toBeGreaterThan(-1);
    expect(db.calls[index].args).toMatchObject({p_business_id:BIZ,p_session_id:'sess-b1',p_message_id:'voice-fixture',p_claim_token:'test-claim'});
    expect(db.calls.some(c=>c.name==='atomic_escalate_to_human')).toBe(false);
    expect(db.calls.slice(index+1).some(c=>c.name==='update_session_cas')).toBe(false);
    expect(replyOf(sender).some(m=>JSON.stringify(m).includes('Connecting you to a team member'))).toBe(true);
  });
  it('suppresses localized shared fallback if merchant selection changes during translation',async()=>{
    let current=true;
    const db=createDb(state('select_service',{_detected_language:'fr'}),'shared',{sharedBinding:true,sharedCheck:()=>current,languages:['en','fr']});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
    bot.setSharedVoiceLoader(loadVoice('select_service',null));
    vi.mocked(translateBotResponse).mockImplementationOnce(async text=>{await Promise.resolve();current=false;return text;});
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    expect(current).toBe(false);expect(replyOf(sender)).toEqual([]);
  });
  it('suppresses direct shared clarification if selection changes while understanding is in flight',async()=>{
    let current=true;
    const {ConversationOrchestrator}=await import('../conversation-orchestrator');
    const spy=vi.spyOn(ConversationOrchestrator.prototype,'understand').mockImplementationOnce(async()=>{
      await Promise.resolve();current=false;
      return {mode:'business',intent:'booking',confidence:0.6,entities:{},missingFields:[],ambiguities:[],recommendedAction:'show_clarification',activeCapability:'scheduling'};
    });
    try{
      const db=createDb(state('select_service'),'shared',{sharedBinding:true,sharedCheck:()=>current});
      const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
      bot.setSharedVoiceLoader(loadVoice('select_service','lavender arrangement please'));
      await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
      expect(spy).toHaveBeenCalledOnce();expect(current).toBe(false);expect(replyOf(sender)).toEqual([]);
    }finally{spy.mockRestore();}
  });
  it('suppresses confirmation of a valid correction if a merchant switch occurs after its CAS',async()=>{
    let current=true;
    const {ConversationOrchestrator}=await import('../conversation-orchestrator');
    const corrected='2026-11-21';
    const spy=vi.spyOn(ConversationOrchestrator.prototype,'understand').mockResolvedValueOnce({
      mode:'business',intent:'modify_existing',confidence:0.9,entities:{},missingFields:[],ambiguities:[],
      recommendedAction:'apply_correction',activeCapability:'scheduling',
      corrections:[{field:'date',oldValue:'2026-11-20',newValue:corrected,confidence:0.9}],
    });
    try{
      const db=createDb(state('select_service'),'shared',{sharedBinding:true,sharedCheck:()=>current,
        onSessionCas:args=>{if((args.p_session_data as Record<string,unknown>)?.selected_date===corrected)current=false;}});
      const sender=createCaptureSender();const bot=makeBot(db,sender,false,BIZ,true);
      bot.setSharedVoiceLoader(loadVoice('select_service','lavender arrangement please'));
      await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
      expect(spy).toHaveBeenCalledOnce();expect(current).toBe(false);expect(replyOf(sender)).toEqual([]);
    }finally{spy.mockRestore();}
  });
  it.each(['shared','dedicated','typed'] as const)('generic %s flow preserves canonical contact fields but masks verified voice log content',async kind=>{
    const sentinel='Synthetic Sentinel';
    const db=createDb(state('collect_name',{_inbound_channel_id:kind==='shared'?'ch-shared':'ch-1'}),kind==='shared'?'shared':'dedicated',{sharedBinding:kind==='shared'});
    const sender=createCaptureSender();const bot=makeBot(db,sender,kind==='dedicated',BIZ,kind==='shared');
    if(kind==='shared') bot.setSharedVoiceLoader(loadVoice('collect_name',sentinel));
    if(kind==='dedicated') bot.setDedicatedVoiceLoader(async()=>({businessId:BIZ,channelId:'ch-1',sessionId:'sess-b1',sessionVersion:0,
      currentStep:'collect_name',chatOnly:false,text:sentinel,guidance:VOICE_FAILURE_TEXT,media:null}));
    await bot.handleMessage(PHONE,kind==='typed'?sentinel:'',kind==='typed'?'text':'audio',PNID,kind==='shared'?undefined:BIZ,undefined,'voice-fixture');
    const cas=db.calls.filter(c=>c.name==='update_session_cas');
    const logs=cas.flatMap(c=>(c.args?.p_conversation_log as Array<{role:string;content:string}>|null)??[]);
    expect(logs.some(entry=>entry.role==='user'&&entry.content===(kind==='typed'?sentinel:'[Voice message]'))).toBe(true);
    if(kind!=='typed')expect(logs.some(entry=>entry.role==='user'&&entry.content.includes(sentinel))).toBe(false);
    expect(cas.some(c=>JSON.stringify(c.args?.p_session_data).includes('Synthetic'))).toBe(true);
  });
  it.each([null,'Please cancel my order'])('stores authorized chat audio only at selected merchant; transcript %s',async text=>{
    const biz='00000000-0000-4000-a000-000000000001';
    const session={...state('chat_handoff'),business_id:biz,session_data:{...state('chat_handoff').session_data,business_id:biz}};
    const db=createDb(session,'shared',{sharedBinding:true,businessId:biz});
    const sender=createCaptureSender();const bot=makeBot(db,sender,false,biz,true);
    bot.setSharedVoiceLoader(loadVoice('chat_handoff',text,{buffer:Buffer.from([1,2,3]),mimeType:'audio/ogg'}));
    await bot.handleMessage(PHONE,'','audio',PNID,undefined,undefined,'voice-fixture');
    const recorded=db.calls.find(c=>c.name==='chat_messages'&&c.payload)?.payload;
    expect(recorded).toMatchObject({business_id:biz,message_text:text??'[Voice message]',media_type:'audio'});
    expect(typeof recorded?.media_url==='string' && recorded.media_url.startsWith(biz+'/chat-audio/voice-inbound-')).toBe(true);
    expect(db.calls.some(c=>c.name==='llm_classifications'||c.name==='deactivate_session_atomic')).toBe(false);
  });
});
