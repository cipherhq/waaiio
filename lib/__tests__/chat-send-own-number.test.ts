/** Staff send to a customer who has not written to the shop's own number (C43, C46): the one reason that is named. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MetaApiError } from '@/lib/channels/meta-api-error';

const H = vi.hoisted(() => ({ send: vi.fn(), refused: vi.fn(), writes: 0 }));
vi.mock('@/lib/channels/own-number-shop', () => ({ refusedBeforeFirstMessage: H.refused }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: () => {
  const q: any = { single: async () => ({ data: { owner_id: 'owner' } }), maybeSingle: async () => ({ data: null }) };
  for (const m of ['select', 'eq']) q[m] = () => q;
  for (const m of ['insert', 'upsert', 'update']) q[m] = () => { H.writes++; return q; };
  return q;
} }) }));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner' } }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/merchants/recipient-permission', () => ({ hasRecipientPermission: async () => true, RECIPIENT_POLICY: 'policy' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { async resolveByBusinessId() { return { channel: { id: 'ch' }, sender: { sendText: H.send, sendAudio: H.send } }; } } }));
import { POST } from '@/app/api/chat/send/route';

const error = new MetaApiError('closed', 400, 131047);
const call = (body: object) => POST(new NextRequest('https://x.test', { method: 'POST', body: JSON.stringify({ businessId: 'shop', customerPhone: '+234801', ...body }) }));
beforeEach(() => { H.send.mockReset().mockRejectedValue(error); H.refused.mockReset().mockResolvedValue(true); H.writes = 0; });

describe.each([['text', { messageText: 'Hi' }], ['voice', { audioUrl: 'https://x.test/a' }]])('%s', (_name, body) => {
  it('names the reason and records nothing as sent', async () => {
    const res = await call(body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'customer_not_on_new_number', error: "This customer hasn't messaged your new number yet." });
    expect(H.refused).toHaveBeenCalledWith(expect.anything(), 'shop', 'ch', '234801', error);
    expect(H.writes).toBe(0);
  });
  it('any other failure answers as before', async () => {
    H.refused.mockResolvedValue(false);
    const res = await call(body);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(H.writes).toBe(0);
  });
  it('a send that works is not checked', async () => {
    H.send.mockResolvedValue({ success: true });
    expect((await call(body)).status).toBe(200);
    expect(H.refused).not.toHaveBeenCalled();
  });
});
