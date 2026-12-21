/**
 * Own-number plan r5 P1: every attempt the app sender writes carries the channel row and phone id
 * the sender was really built from (the M564 billing check decides the payer from them).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/channels/send-guard', () => ({ assertMessagingAllowed: vi.fn(), MessagingSuspendedError: class extends Error {} }));
const { rpc, sendText, sendTemplate } = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { rpc: vi.fn(), sendText: vi.fn(), sendTemplate: vi.fn() };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc }) }));
vi.mock('../meta-cloud', () => ({ MetaCloudService: class { sendText = sendText; sendTemplate = sendTemplate; } }));

import { ChannelResolver } from '../channel-resolver';
import { assertMessagingAllowed } from '@/lib/channels/send-guard';
import { encryptToken } from '@/lib/encryption';

const SHOP = 'shop-1';
type Row = Record<string, unknown>;
let channel: Row;
let inserts: Row[];

const channelRow = (over: Row): Row => ({
  id: 'ch-own', country_code: 'NG', phone_number: '2348000000000', channel_type: 'dedicated', business_id: SHOP, is_active: true,
  provider: 'meta_cloud', waba_id: 'w', phone_number_id: 'pnid-own', meta_access_token: 'key', meta_token_expires_at: null, ...over,
});

function from(table: string) {
  const c: Record<string, any> = {};
  for (const m of ['select', 'order', 'limit']) c[m] = () => c;
  c.eq = () => c;
  c.insert = (row: Row) => { inserts.push(row); return c; };
  c.update = () => ({ eq: async () => ({ error: null }) });
  const read = async () => ({ error: null, data: table === 'message_send_attempts' ? { id: 'attempt-1' }
    : table === 'businesses' ? { country_code: 'NG', assigned_channel_id: channel.id, whatsapp_channel_id: null, wa_method: 'shared' } : channel });
  c.single = read; c.maybeSingle = read;
  return c;
}
const resolver = () => new ChannelResolver({ from, rpc: async () => ({ data: null, error: null }) } as any);

beforeEach(() => {
  channel = channelRow({});
  inserts = [];
  rpc.mockReset().mockResolvedValue({ data: { enforcement_required: false, reason: 'merchant_account' }, error: null });
  sendText.mockReset().mockResolvedValue({ messageId: 'wamid.1' });
  sendTemplate.mockReset().mockResolvedValue({ messageId: 'wamid.2' });
  vi.mocked(assertMessagingAllowed).mockReset().mockResolvedValue(undefined);
});

describe('attempts carry the channel they were sent on', () => {
  it('own number, fresh and cached sender: channel id and phone id stamped, message sent, nothing settled', async () => {
    const r = resolver();
    for (let i = 0; i < 2; i++) {
      const resolved = await r.resolveByBusinessId(SHOP);
      await resolved!.sender.sendText({ to: '+2348012345678', text: 'hi' });
    }
    expect(inserts).toHaveLength(2);
    for (const row of inserts) expect(row).toMatchObject({ business_id: SHOP, attempt_scope: 'business', channel_id: 'ch-own', phone_number_id: 'pnid-own' });
    for (const row of inserts) expect(row).not.toHaveProperty('payer');
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls.map(call => call[0])).toEqual(['check_or_authorize_send', 'check_or_authorize_send']);
  });

  it('shared number: stamped with the shared row, still the sending shop\'s attempt', async () => {
    channel = channelRow({ id: 'ch-shared', channel_type: 'shared', business_id: null, phone_number_id: 'pnid-shared' });
    const resolved = await resolver().resolveByBusinessId(SHOP);
    await resolved!.sender.sendText({ to: '+2348012345678', text: 'hi' });
    expect(inserts[0]).toMatchObject({ business_id: SHOP, channel_id: 'ch-shared', phone_number_id: 'pnid-shared' });
  });

  it.each([
    ['channel id', (r: ChannelResolver) => r.resolveByChannelId('ch-own')],
    ['channel id for the shop', (r: ChannelResolver) => r.resolveByChannelIdForBusiness('ch-own', SHOP)],
    ['phone id', (r: ChannelResolver) => r.resolveByPhoneNumberId('pnid-own')],
    ['phone', (r: ChannelResolver) => r.resolveByPhone('2348000000000')],
  ])('resolved by %s', async (_name, resolve) => {
    const resolved = await resolve(resolver());
    await resolved!.sender.sendText({ to: '+2348012345678', text: 'hi' });
    expect(inserts[0]).toMatchObject({ channel_id: 'ch-own', phone_number_id: 'pnid-own' });
  });

  it('ids supplied by a caller lose to the sender\'s own channel', async () => {
    const sender = (await resolver().resolveByBusinessId(SHOP))!.sender as any;
    const forged = { channelId: 'ch-other', phoneNumberId: 'pnid-other', channel_id: 'ch-other', phone_number_id: 'pnid-other' };
    await sender.sendText({ to: '+2348012345678', text: 'hi', ...forged });
    // The inner call takes recording parameters; force ids past its type, too.
    await sender.withAttemptAndGuard(async () => ({ messageId: 'wamid.2' }), { recipientPhone: '+2348012345678', ...forged });
    expect(inserts).toHaveLength(2);
    for (const row of inserts) expect(row).toMatchObject({ channel_id: 'ch-own', phone_number_id: 'pnid-own' });
  });

  it('a channel mismatch refusal sends nothing', async () => {
    rpc.mockResolvedValue({ data: { authorized: false, reason: 'channel_mismatch' }, error: null });
    const resolved = await resolver().resolveByBusinessId(SHOP);
    await expect(resolved!.sender.sendText({ to: '+2348012345678', text: 'hi' })).rejects.toThrow('Financial authorization denied: channel_mismatch');
    expect(sendText).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});


describe('order-status admission uses the existing financial authority', () => {
  const to = '+2348012345678';
  const utility = { to, templateName: 'order_status_update', languageCode: 'en_US', templateParams: ['ORD-1', 'processing'], messageCategory: 'utility', noRetry: true };
  const service = { to, text: 'Order ORD-1 is processing.', messageCategory: 'service', noRetry: true };

  it.each(['shared', 'waaiio_hosted', 'embedded_signup'])('both categories reach the gate using the actual %s sender and exact attempt context', async method => {
    channel = channelRow({ channel_type: method === 'shared' ? 'shared' : 'dedicated',
      connection_method: method, connection_status: 'active', business_id: method === 'shared' ? null : SHOP,
      meta_access_token: method === 'embedded_signup' ? encryptToken('synthetic-own-key') : 'key' });
    rpc.mockImplementation(async (name: string) => {
      expect(name).toBe('check_or_authorize_send');
      expect(['utility', 'service']).toContain(inserts.at(-1)?.message_category);
      return { data: { authorized: true }, error: null };
    });
    const sender = (await resolver().resolveByBusinessId(SHOP))!.sender;
    expect(await sender.sendTemplate!(utility)).toMatchObject({ success: true, messageId: 'wamid.2' });
    expect(await sender.sendText(service)).toMatchObject({ success: true, messageId: 'wamid.1' });
    expect(inserts).toHaveLength(2);
    expect(inserts[0]).toMatchObject({ business_id: SHOP, channel_id: channel.id, phone_number_id: channel.phone_number_id, template_name: 'order_status_update', message_category: 'utility' });
    expect(inserts[1]).toMatchObject({ business_id: SHOP, channel_id: channel.id, phone_number_id: channel.phone_number_id, template_name: null, message_category: 'service' });
    for (const row of inserts) {
      expect(row).not.toHaveProperty('payer');
      expect(row.billing_purpose).toBeNull();
      expect(row.currency_code).toBeNull();
    }
    expect(sendTemplate).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledOnce();
  });

  it.each(['utility', 'service'])('a denied %s financial admission makes zero provider calls', async category => {
    rpc.mockResolvedValue({ data: { authorized: false, reason: 'insufficient_allowance_balance' }, error: null });
    const sender = (await resolver().resolveByBusinessId(SHOP))!.sender;
    await expect(category === 'utility' ? sender.sendTemplate!(utility) : sender.sendText(service)).rejects.toThrow('Financial authorization denied: insufficient_allowance_balance');
    expect(inserts[0]).toMatchObject({ message_category: category, status: 'pending_authorization' });
    expect(rpc).toHaveBeenCalledOnce();
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('suspension before financial admission makes no provider calls', async () => {
    vi.mocked(assertMessagingAllowed).mockRejectedValueOnce(new Error('Messaging suspended'));
    const sender = (await resolver().resolveByBusinessId(SHOP))!.sender;
    await expect(sender.sendTemplate!(utility)).rejects.toThrow('Messaging suspended');
    expect(inserts[0]).toMatchObject({ message_category: 'utility', status: 'pending_authorization' });
    expect(rpc).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });
});
