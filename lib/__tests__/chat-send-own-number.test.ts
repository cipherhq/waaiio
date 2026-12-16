/**
 * Staff send refused by WhatsApp (C43, C46; Owner Q7 A; interpretation I3). The route names two reasons, in this
 * order, and every other failure answers as before. Real route; the reason helper is stubbed (its own tests are in
 * own-number-open.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MetaApiError } from '@/lib/channels/meta-api-error';

const H = vi.hoisted(() => ({ send: vi.fn(), reason: vi.fn(), writes: 0, signed: 0 }));
vi.mock('@/lib/channels/own-number-shop', () => ({ sendRefusalReason: H.reason }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({
  storage: { from: () => ({ createSignedUrl: async () => { H.signed++; return { data: { signedUrl: 'https://signed.test/voice' }, error: null }; } }) },
  from: () => {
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
const SHOP = '22222222-2222-4222-8222-222222222222';
const call = (body: object) => POST(new NextRequest('https://x.test', { method: 'POST', body: JSON.stringify({ businessId: SHOP, customerPhone: '+234801', ...body }) }));
beforeEach(() => { H.send.mockReset().mockRejectedValue(error); H.reason.mockReset().mockResolvedValue('not_messaged_yet'); H.writes = 0; H.signed = 0; });

describe.each([['text', { messageText: 'Hi' }], ['voice', { audioPath: `${SHOP}/chat-audio/0b5e8c1e-0000-4000-8000-000000000001.webm` }]])('%s', (_name, body) => {
  it('1. not messaged the new number yet: names it and records nothing as sent', async () => {
    const res = await call(body);
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toEqual({ code: 'customer_not_on_new_number', error: "This customer hasn't messaged your new number yet." });
    expect(sendFailureText(json)).toBe("This customer hasn't messaged your new number yet.");
    expect(H.reason).toHaveBeenCalledWith(expect.anything(), SHOP, 'ch', '234801', error);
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
  it('M598 T-H9 (Q14): past the free replies and the grace with no credit, staff are told to top up', async () => {
    H.send.mockRejectedValue(new Error('Financial authorization denied: reply_limit_no_credit'));
    const res = await call(body);
    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json).toEqual({ code: 'reply_limit_no_credit', error: 'Top up to keep replying' });
    expect(sendFailureText(json)).toBe('Top up to keep replying');
    expect(H.reason).not.toHaveBeenCalled();
    expect(H.writes).toBe(0);
  });
  it('M598 T-H9: a staff reply is sent as staff_chat (counted, may use grace)', async () => {
    H.send.mockResolvedValue({ success: true });
    expect((await call(body)).status).toBe(200);
    expect(H.send).toHaveBeenCalledWith(expect.objectContaining({ messageCategory: 'service', billingPurpose: 'staff_chat' }));
  });
  it('a send that works is not checked', async () => {
    H.send.mockResolvedValue({ success: true });
    expect((await call(body)).status).toBe(200);
    expect(H.reason).not.toHaveBeenCalled();
  });
});

describe('voice note path (M634): only this business\'s own chat-audio objects are signed and sent', () => {
  const OBJ = '0b5e8c1e-0000-4000-8000-000000000001';
  const OTHER = '33333333-3333-4333-8333-333333333333';
  it.each([
    ['another business\'s folder', `${OTHER}/chat-audio/${OBJ}.webm`],
    ['the shared folder', `shared/chat-audio/${OBJ}.webm`],
    ['a form upload of this business', `${SHOP}/form-uploads/tok123/f_doc-${OBJ}.pdf`],
    ['a path with ..', `${SHOP}/chat-audio/../${OBJ}.webm`],
    ['a dot-dot name', `${SHOP}/chat-audio/..`],
    ['an http URL', 'https://evil.test/a.webm'],
    ['a public bucket URL', `https://x.supabase.co/storage/v1/object/public/business-documents/${SHOP}/chat-audio/${OBJ}.webm`],
  ])('%s: 400, nothing signed, sent or recorded', async (_name, audioPath) => {
    H.send.mockResolvedValue({ success: true });
    const res = await call({ audioPath });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid voice message' });
    expect(H.signed).toBe(0);
    expect(H.send).not.toHaveBeenCalled();
    expect(H.writes).toBe(0);
  });

  it('this business\'s own voice note is signed once and sent', async () => {
    H.send.mockResolvedValue({ success: true });
    expect((await call({ audioPath: `${SHOP}/chat-audio/${OBJ}.webm` })).status).toBe(200);
    expect(H.signed).toBe(1);
    expect(H.send).toHaveBeenCalledTimes(1);
  });
});

describe('sendFailureText', () => {
  it.each([[null], [{}], [{ code: 'other' }]])('%j: the generic text', (body) => {
    expect(sendFailureText(body as { code?: string } | null)).toBe("We couldn't send the message. Please try again.");
  });
});
