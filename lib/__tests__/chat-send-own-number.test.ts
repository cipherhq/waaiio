/**
 * Staff send refused by WhatsApp (C43, C46; Owner Q7 A; interpretation I3). The route names two reasons, in this
 * order, and every other failure answers as before. Real route; the reason helper is stubbed (its own tests are in
 * own-number-open.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MetaApiError } from '@/lib/channels/meta-api-error';

const H = vi.hoisted(() => ({ send: vi.fn(), reason: vi.fn(), writes: 0 }));
vi.mock('@/lib/channels/own-number-shop', () => ({ sendRefusalReason: H.reason }));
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
import { sendFailureText } from '@/lib/own-number-words';

const error = new MetaApiError('closed', 400, 131047);
const call = (body: object) => POST(new NextRequest('https://x.test', { method: 'POST', body: JSON.stringify({ businessId: 'shop', customerPhone: '+234801', ...body }) }));
beforeEach(() => { H.send.mockReset().mockRejectedValue(error); H.reason.mockReset().mockResolvedValue('not_messaged_yet'); H.writes = 0; });

describe.each([['text', { messageText: 'Hi' }], ['voice', { audioUrl: 'https://x.test/a' }]])('%s', (_name, body) => {
  it('1. not messaged the new number yet: names it and records nothing as sent', async () => {
    const res = await call(body);
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toEqual({ code: 'customer_not_on_new_number', error: "This customer hasn't messaged your new number yet." });
    expect(sendFailureText(json)).toBe("This customer hasn't messaged your new number yet.");
    expect(H.reason).toHaveBeenCalledWith(expect.anything(), 'shop', 'ch', '234801', error);
    expect(H.writes).toBe(0);
  });
  it('2. window closed (shared or own): the approved 24-hour line, nothing recorded', async () => {
    H.reason.mockResolvedValue('window_closed');
    const res = await call(body);
    expect(res.status).toBe(409);
    const json = await res.json();
    const line = "WhatsApp only lets you reply within 24 hours of the customer's last message. Ask them to message you again.";
    expect(json).toEqual({ code: 'reply_window_closed', error: line });
    expect(sendFailureText(json)).toBe(line);
    expect(H.writes).toBe(0);
  });
  it('3. any other failure, or a failed read: answers as before, staff see the generic text', async () => {
    H.reason.mockResolvedValue(null);
    const res = await call(body);
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json).toEqual({ error: 'Internal server error' });
    expect(sendFailureText(json)).toBe("We couldn't send the message. Please try again.");
    expect(H.writes).toBe(0);
  });
  it('a send that works is not checked', async () => {
    H.send.mockResolvedValue({ success: true });
    expect((await call(body)).status).toBe(200);
    expect(H.reason).not.toHaveBeenCalled();
  });
});

describe('sendFailureText', () => {
  it.each([[null], [{}], [{ code: 'other' }]])('%j: the generic text', (body) => {
    expect(sendFailureText(body as { code?: string } | null)).toBe("We couldn't send the message. Please try again.");
  });
});
