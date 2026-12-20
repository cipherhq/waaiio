/**
 * WhatsApp Flow sign-up (Owner decision 2026-11-07): the trial is never set by
 * hand. The free credit starts only through activate_trial_if_eligible after
 * the owner verifies a phone on /dashboard/claim-credit, so this path neither
 * trusts the number in the flow token nor runs the credit check itself.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  createUser: vi.fn(),
  resolveByChannelId: vi.fn(),
  resolveByCountry: vi.fn(),
  rpc: vi.fn(),
  inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
  channelReady: true,
  allocated: true,
  allocationError: false,
  activationError: false,
  retiredCodes: new Set<string>(),
  retirementError: false,
  bizInsertError: null as { code: string; message: string } | null,
}));

vi.mock('@/lib/channels/operation-admission', () => ({
  channelOperationsEnabled: () => true,
  CHANNEL_OPERATIONS_UNAVAILABLE: { message: 'unavailable' },
}));
vi.mock('@/lib/signup-gate', () => ({ isSignupOpen: async () => true }));
vi.mock('@/lib/capabilities/service', () => ({ initCapabilities: async () => undefined }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ max_businesses_per_user: 5 }) }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { resolveByChannelId = m.resolveByChannelId; getSharedChannelForCountry = m.resolveByCountry; },
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => undefined }));
vi.mock('@/lib/onboarding/whatsapp-readiness', () => ({
  allocateSharedChannelForNewBusiness: async () => m.allocationError
    ? { data: null, error: { message: 'allocation unavailable' } }
    : { data: { allocated: m.allocated }, error: null },
  SHARED_CHANNEL_FALLBACK_COUNTRIES: {},
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    auth: { admin: { createUser: m.createUser } },
    rpc: m.rpc,
    from: (table: string) => {
      let op: 'select' | 'insert' | 'update' = 'select';
      let code: string | undefined;
      const q: Record<string, unknown> = {};
      const self = () => q;
      Object.assign(q, {
        select: self, eq: (column: string, value: string) => { if (column === 'bot_code') code = value; return q; }, in: self, or: self, limit: self,
        insert: (row: Record<string, unknown>) => { op = 'insert'; m.inserts.push({ table, row }); return q; },
        update: () => { op = 'update'; return q; },
        maybeSingle: async () => {
          if (table === 'retired_bot_codes') return {
            data: code && m.retiredCodes.has(code) ? { bot_code: code } : null,
            error: m.retirementError ? { message: 'unavailable' } : null,
          };
          if (table === 'whatsapp_channels') return { data: m.channelReady ? { connection_status: 'active' } : null, error: null };
          return { data: null, error: null };
        },
        single: async () => {
          if (table === 'businesses' && op === 'insert') {
            return m.bizInsertError ? { data: null, error: m.bizInsertError } : { data: { id: 'biz-1', name: 'Fixture Biz', bot_code: 'FIXTUREBIZ' }, error: null };
          }
          if (table === 'businesses' && op === 'update') return m.activationError
            ? { data: null, error: { message: 'activation unavailable' } }
            : { data: { id: 'biz-1', status: 'active', assigned_channel_id: 'ch-1' }, error: null };
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => unknown) => resolve({ data: null, count: 0, error: null }),
      });
      return q;
    },
  }),
}));

import { handleOnboardingComplete } from '@/app/api/whatsapp/flow-callback/onboarding';

const submission = {
  first_name: 'Ada', last_name: 'Lovelace', email: 'owner@example.com', password: 'Fixture-Passw0rd!',
  business_name: 'Fixture Biz', category: 'salon', country: 'NG',
};
const run = () => handleOnboardingComplete('onboarding:2348012345678', submission);

beforeEach(() => {
  vi.clearAllMocks();
  m.inserts = [];
  m.channelReady = true;
  m.allocated = true;
  m.allocationError = false;
  m.activationError = false;
  m.resolveByChannelId.mockReset();
  m.resolveByCountry.mockReset();
  m.retiredCodes.clear();
  m.retirementError = false;
  m.bizInsertError = null;
  m.createUser.mockResolvedValue({ data: { user: { id: 'owner-1' } }, error: null });
});

describe('WhatsApp Flow sign-up and the free credit', () => {
  it('completes, and never saves the flow-token number as a confirmed phone', async () => {
    expect((await run()).success).toBe(true);
    expect(m.createUser).toHaveBeenCalledTimes(1);
    const attrs = m.createUser.mock.calls[0][0];
    expect(attrs).toMatchObject({ email: 'owner@example.com', email_confirm: true });
    expect(attrs).not.toHaveProperty('phone');
    expect(attrs).not.toHaveProperty('phone_confirm');
  });

  it('uses the verified assigned NG channel for the successful signup notice, without country fallback on failure', async () => {
    m.resolveByChannelId.mockResolvedValue(null);
    expect((await run()).success).toBe(true);
    expect(m.resolveByChannelId).toHaveBeenCalledExactlyOnceWith('ch-1');
    expect(m.resolveByCountry).not.toHaveBeenCalled();
  });
  it('sends a verified signup confirmation through the exact assigned sender', async () => {
    vi.useFakeTimers();
    try {
      const sendText = vi.fn();
      m.resolveByChannelId.mockResolvedValue({
        channel: { id: 'ch-1', country_code: 'NG', provider: 'meta_cloud', channel_type: 'shared', business_id: null,
          is_active: true, connection_status: 'active', phone_number: '2348000000001', phone_number_id: '10001', waba_id: '20001', shared_routing_priority: 100 },
        sender: { sendText },
      });
      expect((await run()).success).toBe(true);
      expect(sendText).toHaveBeenCalledExactlyOnceWith({ to: '2348012345678', text: expect.stringContaining('is live on Waaiio') });
      expect(m.resolveByCountry).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['readiness', 'activation', 'allocation'] as const)('does not reroute a pending NG signup when %s is unverified', async failure => {
    if (failure === 'readiness') m.channelReady = false;
    if (failure === 'activation') m.activationError = true;
    if (failure === 'allocation') m.allocationError = true;
    const sendText = vi.fn();
    m.resolveByCountry.mockResolvedValue({ sender: { sendText } });
    expect(await run()).toMatchObject({ success: false, error: expect.stringContaining('allocation pending') });
    expect(m.resolveByCountry).not.toHaveBeenCalled();
    expect(m.resolveByChannelId).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'ch-2', connection_status: 'active', business_id: null },
    { id: 'ch-1', connection_status: 'disconnected', business_id: null },
    { id: 'ch-1', connection_status: 'active', business_id: 'another-business' },
  ])('does not send from a changed or unready assigned transport', async changes => {
    const sendText = vi.fn();
    m.resolveByChannelId.mockResolvedValue({
      channel: { country_code: 'NG', provider: 'meta_cloud', channel_type: 'shared', is_active: true,
        phone_number: '2348000000001', phone_number_id: '10001', waba_id: '20001', shared_routing_priority: 100, ...changes },
      sender: { sendText },
    });
    expect((await run()).success).toBe(true);
    expect(m.resolveByChannelId).toHaveBeenCalledExactlyOnceWith('ch-1');
    expect(m.resolveByCountry).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('uses the country default for a genuinely unassigned signup notice', async () => {
    m.allocated = false;
    const sendText = vi.fn();
    m.resolveByCountry.mockResolvedValue({ sender: { sendText } });
    expect(await run()).toMatchObject({ success:false, error:expect.stringContaining('allocation pending') });
    expect(m.resolveByChannelId).not.toHaveBeenCalled();
    expect(m.resolveByCountry).toHaveBeenCalledExactlyOnceWith('NG');
    expect(sendText).toHaveBeenCalledExactlyOnceWith({ to: '2348012345678', text: expect.stringContaining('registration received') });
  });

  it('skips an otherwise available retired code and tries another suffix', async () => {
    m.retiredCodes.add('FIXTUREBIZ');
    expect((await run()).success).toBe(true);
    const biz = m.inserts.find(i => i.table === 'businesses')!.row;
    expect(biz.bot_code).not.toBe('FIXTUREBIZ');
    expect(biz.bot_code).toMatch(/^FIXTUREBIZ[A-Z0-9]+$/);
  });

  it('returns the existing taken-name message if the database guard blocks an in-flight allocation', async () => {
    const message = 'Bot code is already taken. Please choose a different one.';
    m.bizInsertError = { code: '23514', message };
    expect(await run()).toMatchObject({ success: false, error: message });
  });

  it('does not insert a business if the retirement lookup fails', async () => {
    m.retirementError = true;
    expect((await run()).success).toBe(false);
    expect(m.inserts.find(i => i.table === 'businesses')).toBeUndefined();
  });

  it('never sets the trial by hand on the new business', async () => {
    await run();
    const biz = m.inserts.find(i => i.table === 'businesses')!.row;
    expect(biz).not.toHaveProperty('trial_ends_at');
    expect(biz.subscription_tier).toBe('free');
  });

  it('does not run the credit check itself (it runs when the owner claims)', async () => {
    await run();
    expect(m.rpc).not.toHaveBeenCalledWith('activate_trial_if_eligible', expect.anything());
  });
});
