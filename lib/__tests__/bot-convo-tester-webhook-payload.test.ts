// #1665 r7 F4 / S1: the conversation tester's signed payload is accepted by the REAL Meta webhook
// route (real HMAC check, no crypto mock) and reaches the bot as Meta would deliver it: typed text
// as text, a button tap and a list-row pick as their IDs. Channel resolution, the event claim and
// the bot itself are mocked boundaries, as in customer-suspension-webhook-1103.test.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AsyncLocalStorage } from 'node:async_hooks';
// Next.js puts AsyncLocalStorage on globalThis on the server; the capture labels use that global.
Object.assign(globalThis, { AsyncLocalStorage });
import { buildSignedRequest, signBody } from '@/scripts/bot-convo-tester/payload';
import type { TurnInput } from '@/scripts/bot-convo-tester/types';

const KEY = 'convo-tester-test-signing-key';
const CUSTOMER = '+12025550101';
const PNID = '123456789012345';
const handleMessage = vi.fn();

const MOCKED = ['@/lib/supabase/service', '@/lib/channels/channel-resolver', '@/lib/channels/inbound-receipts',
  '@/lib/messaging/customer-message-guard', '@/lib/bot/bot.service'];

async function post(body: string, signature: string) {
  const { POST } = await import('@/app/api/webhook/meta-cloud/route');
  return POST(new NextRequest('https://staging.waaiio.com/api/webhook/meta-cloud', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    body,
  }));
}

describe('#1665 F4: signed tester payload through the real webhook route', { timeout: 120_000 }, () => {
  beforeAll(async () => { await import('@/app/api/webhook/meta-cloud/route'); }, 120_000);

  beforeEach(() => {
    vi.resetModules();
    handleMessage.mockReset();
    process.env.META_APP_SECRET = KEY;
    const nothing: any = new Proxy(() => nothing, {
      get: (_t, p) => (p === 'then' ? (r: (v: unknown) => void) => r({ data: null, error: null }) : nothing),
      apply: () => nothing,
    });
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => ({
        from: () => nothing,
        rpc: (name: string) => Promise.resolve(name === 'claim_webhook_event' ? { data: { claimed: true, claim_token: 't' }, error: null } : { data: null, error: null }),
      }),
    }));
    const sender = { bindBusiness: vi.fn(), sendText: vi.fn(async () => ({ success: true })), sendPlatformText: vi.fn(async () => ({ success: true })) };
    vi.doMock('@/lib/channels/channel-resolver', () => ({
      ChannelResolver: class {
        async resolveByPhoneNumberId(id: string) {
          return {
            channel: { id: 'ch', business_id: null, provider: 'meta_cloud', phone_number_id: id },
            sender,
            cloud: { markAsRead: vi.fn(async () => undefined), downloadMediaWithin: vi.fn() },
          };
        }
      },
    }));
    vi.doMock('@/lib/channels/inbound-receipts', () => ({ recordInboundReceipt: vi.fn(async () => undefined) }));
    vi.doMock('@/lib/messaging/customer-message-guard', () => ({ installCustomerReplyGuard: () => ({ finish: async () => undefined }) }));
    vi.doMock('@/lib/bot/bot.service', () => ({ BotService: class { handleMessage = handleMessage; setInboundLocation() {} markSuspensionGated() {} } }));
  });

  afterEach(() => {
    for (const m of MOCKED) vi.doUnmock(m);
    delete process.env.META_APP_SECRET;
  });

  it.each<[string, TurnInput, string]>([
    ['typed text', { kind: 'text', text: 'Hi' }, 'Hi'],
    ['a reply-button tap', { kind: 'button', id: 'btn_view_menu', title: 'View menu' }, 'btn_view_menu'],
    ['a list-row pick', { kind: 'row', id: 'svc_0a0a', title: 'Haircut' }, 'svc_0a0a'],
  ])('%s is verified, routed to the addressed number and reaches the bot as Meta would send it', async (_label, input, expectedText) => {
    const req = buildSignedRequest(input, { from: CUSTOMER, phoneNumberId: PNID }, KEY);
    const res = await post(req.body, req.headers['x-hub-signature-256']);
    expect(res.status).toBe(200);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    const [from, text, , phoneNumberId, , , metaMsgId] = handleMessage.mock.calls[0];
    expect(from).toBe('12025550101');
    expect(text).toBe(expectedText);
    expect(phoneNumberId).toBe(PNID);
    expect(metaMsgId).toBe(req.messageId);
  });

  it('a payload signed with any other key is refused with 401 and never reaches the bot', async () => {
    const req = buildSignedRequest({ kind: 'text', text: 'Hi' }, { from: CUSTOMER, phoneNumberId: PNID }, 'some-other-key');
    const res = await post(req.body, req.headers['x-hub-signature-256']);
    expect(res.status).toBe(401);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it('a body changed after signing is refused with 401', async () => {
    const req = buildSignedRequest({ kind: 'text', text: 'Hi' }, { from: CUSTOMER, phoneNumberId: PNID }, KEY);
    const res = await post(req.body.replace('"Hi"', '"Hello"'), req.headers['x-hub-signature-256']);
    expect(res.status).toBe(401);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it('S5: a run id in the signed inbound message id is in force while the bot handles that message, and only that one', async () => {
    const seen: unknown[] = [];
    handleMessage.mockImplementation(async () => {
      const { currentCaptureLabels } = await import('@/lib/bot-capture/capture-context');
      seen.push(currentCaptureLabels().runId);
    });
    const withRun = buildSignedRequest({ kind: 'text', text: 'Hi' }, { from: CUSTOMER, phoneNumberId: PNID, runId: 'gh-777-1' }, KEY);
    expect(withRun.messageId.startsWith('wamid.convo-tester.gh-777-1.')).toBe(true);
    expect((await post(withRun.body, withRun.headers['x-hub-signature-256'])).status).toBe(200);
    const plain = buildSignedRequest({ kind: 'text', text: 'Hi' }, { from: CUSTOMER, phoneNumberId: PNID }, KEY);
    expect((await post(plain.body, plain.headers['x-hub-signature-256'])).status).toBe(200);
    const forged = buildSignedRequest({ kind: 'text', text: 'Hi' }, { from: CUSTOMER, phoneNumberId: PNID, messageId: 'wamid.convo-tester.bad id!.x' }, KEY);
    expect((await post(forged.body, forged.headers['x-hub-signature-256'])).status).toBe(200);
    expect(seen).toEqual(['gh-777-1', null, null]);
  });

  it('signBody matches the route\u2019s own sha256= HMAC format', () => {
    expect(signBody('{}', KEY)).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});
