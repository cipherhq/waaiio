// Rider dispatch (T36, S11): the real Meta webhook route reads a dispatch template's quick-reply payload
// (rider invite Accept / No thanks / Stop all invites, the customer's Track) only while
// rider_dispatch_enabled is on. While it is off the tap is dropped as before slice C: the bot never sees it
// and the reply guard is not told it is a rider message. Other template taps (opt-in) are unchanged.
// Channel resolution, the event claim, the bot and the reply guard are mocked boundaries; the switch is an
// in-memory platform_settings row read by the real rider-dispatch pre-check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb } from './helpers/memory-db';

const PHONE = '2348012345678';
const INVITE = 'rdr_inv:0b9c7a52-55a1-4f43-9d0e-1b2c3d4e5f60:acc';
const TRACK = `rdr_cu:${'ab'.repeat(16)}:t`;
const handleMessage = vi.fn();
const guardOptions: Array<Record<string, unknown>> = [];
let db: ReturnType<typeof createMemoryDb>;

function messageBody(msg: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: 'pnid', display_phone_number: '1' },
      contacts: [{ wa_id: PHONE, profile: { name: 'Ada' } }],
      messages: [{ from: PHONE, id: `wamid.${Math.random()}`, timestamp: '1753383000', ...msg }],
    } }] }],
  };
}

async function post(msg: Record<string, unknown>) {
  const { POST } = await import('@/app/api/webhook/meta-cloud/route');
  return POST(new NextRequest('https://www.waaiio.com/api/webhook/meta-cloud', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=test' },
    body: JSON.stringify(messageBody(msg)),
  }));
}

const templateTap = (payload: string) => ({ type: 'button', button: { payload, text: 'Accept' }, context: { id: 'wamid.template' } });

describe('rider dispatch template taps through the webhook (T36)', { timeout: 60_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    handleMessage.mockReset();
    guardOptions.length = 0;
    db = createMemoryDb({ platform_settings: [], customer_suspensions: [] });
    process.env.META_APP_SECRET = 'test-secret';
    vi.doMock('crypto', async () => {
      const actual = await vi.importActual<typeof import('crypto')>('crypto');
      return { ...actual, createHmac: () => ({ update: () => ({ digest: () => 'test' }) }), timingSafeEqual: () => true };
    });
    const nothing: any = new Proxy(() => nothing, {
      get: (_t, p) => (p === 'then' ? (r: (v: unknown) => void) => r({ data: null, error: null }) : nothing),
      apply: () => nothing,
    });
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => ({
        from: (table: string) => (table === 'platform_settings' || table === 'customer_suspensions' ? db.from(table) : nothing),
        rpc: (name: string) => Promise.resolve(name === 'claim_webhook_event'
          ? { data: { claimed: true, claim_token: 'token' }, error: null } : { data: null, error: null }),
      }),
    }));
    const sender = {
      bindBusiness: vi.fn(),
      sendText: vi.fn(async () => ({ success: true })),
      sendPlatformText: vi.fn(async () => ({ success: true })),
    };
    vi.doMock('@/lib/channels/channel-resolver', () => ({
      ChannelResolver: class {
        async resolveByPhoneNumberId() {
          return {
            channel: { id: 'ch', business_id: 'biz-a', provider: 'meta_cloud', phone_number_id: 'pnid' },
            sender,
            cloud: { markAsRead: vi.fn(async () => undefined), downloadMediaWithin: vi.fn() },
          };
        }
      },
    }));
    vi.doMock('@/lib/channels/inbound-receipts', () => ({ recordInboundReceipt: vi.fn(async () => undefined) }));
    vi.doMock('@/lib/messaging/customer-message-guard', () => ({
      installCustomerReplyGuard: (_s: unknown, _db: unknown, _p: unknown, opts: Record<string, unknown>) => {
        guardOptions.push(opts);
        return { finish: async () => undefined };
      },
    }));
    vi.doMock('@/lib/bot/bot.service', () => ({ BotService: class { handleMessage = handleMessage; setInboundLocation() {} markSuspensionGated() {} } }));
  });

  afterEach(() => {
    for (const m of ['crypto', '@/lib/supabase/service', '@/lib/channels/channel-resolver', '@/lib/channels/inbound-receipts',
      '@/lib/messaging/customer-message-guard', '@/lib/bot/bot.service']) vi.doUnmock(m);
    delete process.env.META_APP_SECRET;
  });

  const setSwitch = (on: boolean) => { db.tables.platform_settings = [{ key: 'rider_dispatch_enabled', value: on }]; };

  it.each([[INVITE], [TRACK]])('switch off: %s is dropped; the bot never sees it and it is not a rider message', async payload => {
    setSwitch(false);
    expect((await post(templateTap(payload))).status).toBe(200);
    expect(handleMessage).not.toHaveBeenCalled();
    expect(guardOptions).toHaveLength(1);
    expect(guardOptions[0].isRiderDispatch).toBe(false);
  });

  it('switch missing (never set) behaves as off', async () => {
    expect((await post(templateTap(INVITE))).status).toBe(200);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it.each([[INVITE], [TRACK]])('switch on: %s reaches the bot as a button tap and is a rider message (not limited)', async payload => {
    setSwitch(true);
    expect((await post(templateTap(payload))).status).toBe(200);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(handleMessage.mock.calls[0][0]).toBe(PHONE);
    expect(handleMessage.mock.calls[0][1]).toBe(payload);
    expect(guardOptions[0].isRiderDispatch).toBe(true);
  });

  it('switch on: an unknown template payload that only looks like a dispatch id is still dropped', async () => {
    setSwitch(true);
    expect((await post(templateTap('rdr_inv:not-a-uuid:acc'))).status).toBe(200);
    expect(handleMessage).not.toHaveBeenCalled();
  });
});
