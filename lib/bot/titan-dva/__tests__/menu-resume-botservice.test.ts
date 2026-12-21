import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MetaCloudService } from '@/lib/channels/meta-cloud';
import type { BotSession } from '../../bot-types';
import type { StandaloneService } from '../../standalone.service';
import type { BotIntelligenceService } from '../../bot-intelligence';

const mocks = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { db: null as unknown as SupabaseClient };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => mocks.db }));
vi.mock('@/lib/payments/titan-dva/config', () => ({
  titanDvaEntryEnabled: () => true,
  titanDvaStagingConfig: () => ({ provider: { domain: 'test', integrationId: 123, secretKey: 'synthetic' }, emailHmacSecret: 'synthetic' }),
}));
vi.mock('@/lib/payments/titan-dva/paystack', () => ({ TitanDvaPaystack: class {} }));
vi.mock('@/lib/payments/titan-dva/account-service', () => ({ TitanDvaAccountService: class {} }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 20 }),
  getPlatformSettingsSync: vi.fn().mockReturnValue({ abuse_cooldown_soft_minutes: 5, abuse_cooldown_hard_minutes: 30, customer_repeat_message_limit: 3 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 19 }),
  checkRateLimit: vi.fn().mockReturnValue({ allowed: true, remaining: 19 }),
}));
vi.mock('@/lib/bot/conversation-guard', () => ({
  checkConversationLimit: vi.fn().mockResolvedValue({ allowed: true }),
  trackOutboundMessage: vi.fn().mockResolvedValue(undefined),
  checkSpendThresholds: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/countries', () => ({
  loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(),
  getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true),
}));
vi.mock('@/lib/circuit-breaker', () => ({
  isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(), CircuitBreakerOpenError: class extends Error {},
}));
vi.mock('@/lib/bot/customer-updates-optin', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/bot/customer-updates-optin')>(),
  updatesAccountRowFor: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/promotions/history', () => ({ hasPromoHistory: vi.fn().mockResolvedValue(false) }));

import { BotService } from '../../bot.service';
import { MetaCloudSender } from '@/lib/channels/message-sender';
import { encryptToken } from '@/lib/encryption';

const businessId = '11111111-1111-4111-8111-111111111111';
const customerId = '22222222-2222-4222-8222-222222222222';
const sessionId = '33333333-3333-4333-8333-333333333333';
const channelId = '44444444-4444-4444-8444-444444444444';
const phone = '2348100000000';
const nonce = 'synthetic-draft';

function fixture(phase: 'manage' | 'stop' | 'invalid' = 'manage') {
  let selectionVersion = 7;
  let selectionBusiness = businessId;
  let moveAfterClaim = false;
  let tapVerified = true;
  const shop = { id: businessId, name: 'Synthetic shop', slug: 'synthetic-shop', status: 'active',
    messaging_suspended: false, category: 'other', flow_type: 'ordering', subscription_tier: 'free',
    trial_ends_at: null, metadata: {}, country_code: 'NG' };
  const sessionData: Record<string, unknown> = { _inbound_channel_id: channelId, active_capability: 'my_account',
    capabilities: ['ordering'], _detected_language: 'en' };
  sessionData._titan_dva = phase === 'invalid' ? 'unreadable-private-draft' : encryptToken(JSON.stringify({
    nonce, expiresAt: Date.now() + 60_000, phase, scope: { businessId, customerId, phone: '+' + phone },
  }));
  let session: BotSession = {
    id: sessionId, whatsapp_number: phone, user_id: customerId, business_id: businessId,
    current_step: 'my_account_menu', session_data: sessionData, conversation_log: [],
    version: 2, is_active: true, expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  const attempts: Array<Record<string, unknown>> = [];
  const guardBusinessIds: unknown[] = [];

  function query(table: string) {
    let columns = '';
    let id: unknown;
    let insert: Record<string, unknown> | undefined;
    const chain: Record<string, any> = {};
    for (const method of ['eq', 'neq', 'in', 'is', 'not', 'or', 'gt', 'gte', 'lt', 'lte', 'limit', 'order', 'range', 'filter', 'update', 'upsert'])
      chain[method] = vi.fn().mockReturnValue(chain);
    chain.eq = vi.fn((key, value) => { if (key === 'id') id = value; return chain; });
    chain.select = vi.fn((fields: string) => { columns = fields; return chain; });
    chain.insert = vi.fn((row: Record<string, unknown>) => { insert = row; if (table === 'message_send_attempts') attempts.push(row); return chain; });
    const result = () => {
      let data: unknown = null;
      if (table === 'platform_settings') data = { value: false };
      else if (table === 'businesses') {
        if (columns === 'messaging_suspended') guardBusinessIds.push(id);
        data = id === businessId ? shop : null;
      } else if (table === 'message_send_attempts') data = insert ? { id: 'synthetic-attempt-' + attempts.length } : tapVerified ? { id: 'synthetic-tap' } : null;
      return { data, error: null, count: 0 };
    };
    chain.maybeSingle = vi.fn(async () => result());
    chain.single = vi.fn(async () => result());
    chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve(resolve({ data: [], error: null, count: 0 }));
    return chain;
  }
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'get_shared_conversation') return { data: { business_id: selectionBusiness, version: selectionVersion, session: structuredClone(session) }, error: null };
    if (name === 'get_bot_context') return { data: { session: structuredClone(session) }, error: null };
    if (name === 'update_session_cas') {
      if (args.p_expected_version !== session.version) return { data: { success: false }, error: null };
      session = { ...session, version: session.version + 1, current_step: args.p_current_step as string ?? session.current_step,
        session_data: (args.p_session_data as Record<string, unknown>) ?? session.session_data };
      if (moveAfterClaim) selectionVersion++;
      return { data: { success: true, version: session.version }, error: null };
    }
    if (name === 'deactivate_session_atomic') {
      session = { ...session, is_active: false };
      return { data: null, error: null };
    }
    if (name === 'record_customer_inbound') return { data: { repeat_count: 1, paused: false }, error: null };
    if (name === 'check_or_authorize_send') return { data: { enforcement_required: false }, error: null };
    if (name === 'svc_dva_eligibility') return { data: { available: false, can_enroll: false }, error: null };
    if (name === 'svc_dva_read_account') return { data: { status: 'missing' }, error: null };
    return { data: null, error: null };
  });
  const db = { from: vi.fn(query), rpc } as unknown as SupabaseClient;
  mocks.db = db;
  const cloud = {
    sendList: vi.fn().mockResolvedValue({ messageId: 'wamid.synthetic-menu' }),
    sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.synthetic-text' }),
    sendButtons: vi.fn().mockResolvedValue({ messageId: 'wamid.synthetic-buttons' }),
  };
  const sender = new MetaCloudSender(cloud as unknown as MetaCloudService, db, {
    id: channelId, phoneNumberId: '123456789',
  });
  const standalone = {} as StandaloneService;
  const intelligence = { isTimedOut: vi.fn().mockReturnValue({ timedOut: false }), resetAbuse: vi.fn() } as unknown as BotIntelligenceService;
  const bot = new BotService(db, sender, standalone, intelligence, value => value,
    { id: channelId, channel_type: 'shared', business_id: null }, 'wamid.synthetic-original');
  const invoke = (text: string, type = 'list') => bot.handleMessage(phone, text, type, '123456789', undefined, undefined, 'wamid.synthetic-inbound');
  return { session: () => session, attempts, guardBusinessIds, rpc, cloud, sender, invoke,
    setSelectionBusiness: (value: string) => { selectionBusiness = value; },
    moveAfterClaim: () => { moveAfterClaim = true; },
    denyTap: () => { tapVerified = false; } };
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Titan private menu resume on a shared number', () => {
  it.each([['manage', 'dva:back:', 'list'], ['stop', 'dva:cancel:', 'button']] as const)(
    '%s resumes the actual account menu with the verified merchant bound to the guarded sender',
    async (phase, prefix, type) => {
      const f = fixture(phase);
      expect(f.sender.boundBusinessId).toBe('');
      await f.invoke(prefix + nonce, type);
      expect(f.session().session_data._titan_dva).toBeUndefined();
      expect(f.session().current_step).toBe('my_account_menu');
      expect(f.cloud.sendText).not.toHaveBeenCalled();
      expect(f.cloud.sendList).toHaveBeenCalledTimes(1);
      expect(f.cloud.sendList).toHaveBeenCalledWith(expect.objectContaining({
        to: phone, sections: [expect.objectContaining({ rows: expect.arrayContaining([
          expect.objectContaining({ id: 'acct_bookings' }), expect.objectContaining({ id: 'acct_back' }),
        ]) })],
      }));
      expect(f.guardBusinessIds.length).toBeGreaterThan(0);
      expect(f.guardBusinessIds.every(id => id === businessId)).toBe(true);
      expect(f.attempts).toEqual([expect.objectContaining({ business_id: businessId, channel_id: channelId })]);
      expect(f.sender.boundBusinessId).toBe(businessId);
    },
  );

  it('clears an invalid private draft and resumes the current menu using the same business', async () => {
    const f = fixture('invalid');
    await f.invoke('hello', 'text');
    expect(f.session().session_data._titan_dva).toBeUndefined();
    expect(f.cloud.sendText).toHaveBeenCalledTimes(1);
    expect(f.cloud.sendList).toHaveBeenCalledTimes(1);
    expect(f.attempts).toHaveLength(2);
    expect(f.attempts.every(row => row.business_id === businessId && row.channel_id === channelId)).toBe(true);
  });

  it('ordinary exit still abandons the private draft and uses the existing exit navigation', async () => {
    const f = fixture();
    await f.invoke('exit', 'text');
    expect(f.session().session_data._titan_dva).toBeUndefined();
    expect(f.session().is_active).toBe(false);
    expect(f.rpc).toHaveBeenCalledWith('deactivate_session_atomic', { p_session_id: sessionId });
    expect(f.cloud.sendList).not.toHaveBeenCalled();
    expect(f.cloud.sendButtons).toHaveBeenCalledTimes(1);
    expect(f.attempts).toEqual([expect.objectContaining({ business_id: businessId, channel_id: channelId })]);
  });

  it('does not resume or emit if selection changes after the private claim', async () => {
    const f = fixture();
    f.moveAfterClaim();
    await f.invoke('dva:back:' + nonce);
    expect(f.cloud.sendList).not.toHaveBeenCalled();
    expect(f.cloud.sendText).not.toHaveBeenCalled();
    expect(f.attempts).toHaveLength(0);
    expect(f.sender.boundBusinessId).toBe('');
  });

  it('consumes a private tap from a different selection without changing the sender', async () => {
    const f = fixture();
    f.setSelectionBusiness('other-business');
    await f.invoke('dva:back:' + nonce);
    expect(f.session().session_data._titan_dva).toBeDefined();
    expect(f.cloud.sendList).not.toHaveBeenCalled();
    expect(f.attempts).toHaveLength(0);
    expect(f.sender.boundBusinessId).toBe('');
  });

  it('rejects an unverified private Back without abandoning the draft or sending', async () => {
    const f = fixture();
    f.denyTap();
    await f.invoke('dva:back:' + nonce);
    expect(f.session().session_data._titan_dva).toBeDefined();
    expect(f.attempts).toHaveLength(0);
    expect(f.sender.boundBusinessId).toBe('');
  });
});
