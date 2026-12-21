import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { WAAIIO_TEMPLATES } from '../provision-templates';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '../shared-approved-template-reference';
import { prepareOrderStatusNotice, revalidateOrderStatusNotice, canSendOrderStatusText } from '../order-status-template';
import { formatCurrencyCode } from '@/lib/constants';

const resolver = vi.hoisted(() => vi.fn());
vi.mock('../channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = resolver; } }));

const scope = { businessId: 'shop', orderId: 'order', status: 'shipped', expectedPhone: '+2348010000000', expectedReference: 'ORD-123' };
const legacy = WAAIIO_TEMPLATES.find(template => template.name === 'order_status_update')!;
const full = SHARED_APPROVED_TEMPLATE_REFERENCE.find(template => template.name === 'order_status_update')!;
const approved = (definition: typeof legacy | typeof full) => ({ ...definition, id: '1', status: 'APPROVED' });

function fixture() {
  const business = { id: 'shop', name: 'Shop', country_code: 'NG', status: 'active', assigned_channel_id: 'channel', whatsapp_channel_id: null, wa_method: 'transfer' };
  const channel = { id: 'channel', channel_type: 'shared', business_id: null, provider: 'meta_cloud', is_active: true,
    connection_status: 'active', connection_method: 'shared', waba_id: '123', phone_number_id: '456',
    meta_access_token: null, meta_token_expires_at: null, phone_number: '2348011111111', country_code: 'NG', shared_routing_priority: 5 } as Record<string, unknown>;
  const order = { id: 'order', business_id: 'shop', user_id: 'user', delivery_phone: '+2348010000000', reference_code: 'ORD-123',
    status: 'shipped', total_amount: 123.45, channel: 'whatsapp', tracking_revision: 1, shipping_carrier: 'DHL', tracking_number: 'TRACK' } as Record<string, unknown>;
  const user = { id: 'user', phone: '2348010000000', phone_confirmed_at: '2026-12-01' } as Record<string, unknown>;
  const token = { business_id: 'shop', order_id: 'order', phone_e164: '+2348010000000', phone_verified: true, used_at: '2026-12-01' } as Record<string, unknown>;
  const legacyWebContact = { available: true };
  const tender: { data: Record<string, unknown> | null } = { data: null };
  const country = { currency_code: 'NGN', is_active: true };
  const profile = { name: 'Ada', fail: false };
  const window = { open: false, onRead: () => {} };
  const inventory = vi.fn().mockResolvedValue({ data: [approved(full)] });
  const sender = { sendTemplate: vi.fn(), sendText: vi.fn() };
  resolver.mockImplementation(async () => ({ channel: { ...channel, ...(channel.channel_type === 'shared' ? { business_id: null } : {}) }, sender, cloud: { getTemplates: inventory } }));
  const reads: Array<{ table: string; filters: Record<string, unknown> }> = [];
  const from = vi.fn((table: string) => {
    const filters: Record<string, unknown> = {};
    const record = () => {
      reads.push({ table, filters: { ...filters } });
      if (table === 'customer_profiles' && profile.fail) throw new Error('cosmetic lookup unavailable');
      if (table === 'whatsapp_inbound_receipts') window.onRead();
      const data = table === 'businesses' ? { ...business } : table === 'whatsapp_channels' ? { ...channel } : table === 'orders' ? { ...order }
        : table === 'countries' ? { ...country } : table === 'web_checkout_tokens' ? legacyWebContact.available ? [{ ...token }] : []
          : table === 'web_order_tenders' ? tender.data && { ...tender.data } : table === 'customer_profiles' ? [{ name: profile.name }]
            : table === 'whatsapp_inbound_receipts' && window.open ? { provider_timestamp: new Date(Date.now() - 60_000).toISOString() }
              : table === 'bot_sessions' && window.open ? [{ conversation_log: [{ role: 'user', timestamp: new Date(Date.now() - 60_000).toISOString() }] }] : null;
      return { data, error: null };
    };
    const query = {
      select: () => query,
      eq: (column: string, value: unknown) => { filters[column] = value; return query; },
      in: (column: string, value: unknown) => { filters[column] = value; return query; },
      maybeSingle: async () => record(),
      limit: () => ({ ...query, then: (resolve: (value: ReturnType<typeof record>) => unknown) => Promise.resolve(record()).then(resolve) }),
      gte: () => query,
      lte: () => query,
      order: () => query,
    };
    return query;
  });
  const getUser = vi.fn(async (): Promise<{ data: { user: Record<string, unknown> | null }; error: null }> => ({ data: { user: { ...user } }, error: null }));
  const db = { from, auth: { admin: { getUserById: getUser } } } as unknown as SupabaseClient;
  return { db, business, order, user, token, tender, legacyWebContact, country, profile, channel, sender, inventory, getUser, reads, window };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('META_CLOUD_ACCESS_TOKEN', 'synthetic-platform-key');
  vi.stubEnv('META_CLOUD_WABA_ID', '123');
});
afterEach(() => vi.unstubAllEnvs());

describe('Order status approved template compatibility', () => {
  it('prepares the exact full positional contract with scoped current order data', async () => {
    const f = fixture();
    const ready = await prepareOrderStatusNotice(f.db, scope);
    expect(ready?.template).toEqual({ templateName: 'order_status_update', languageCode: 'en_US', messageCategory: 'utility',
      templateParams: ['Ada', 'Shop', 'shipped', 'ORD-123', formatCurrencyCode(123.45, 'NGN')] });
    expect(f.reads.filter(read => read.table === 'orders').every(read => read.filters.business_id === 'shop' && read.filters.id === 'order')).toBe(true);
    expect(f.reads.filter(read => read.table === 'customer_profiles').every(read => read.filters.business_id === 'shop')).toBe(true);
    expect(f.getUser).toHaveBeenCalledWith('user');
    expect(f.sender.sendTemplate).not.toHaveBeenCalled();
  });

  it('uses a generic greeting if the cosmetic profile lookup throws and never uses the name as authority', async () => {
    const f = fixture(); f.profile.fail = true;
    const notice = await prepareOrderStatusNotice(f.db, scope);
    expect(notice?.template?.templateParams).toEqual(['there', 'Shop', 'shipped', 'ORD-123', formatCurrencyCode(123.45, 'NGN')]);
    f.profile.fail = false; f.profile.name = 'Updated name';
    expect(await revalidateOrderStatusNotice(f.db, notice!)).toBe(true);
    expect(f.reads.filter(read => read.table === 'customer_profiles')).toHaveLength(1);
  });

  it('retains an approved legacy shape with no full-only data or user lookup', async () => {
    const f = fixture(); f.order.user_id = null; f.order.total_amount = null; f.inventory.mockResolvedValue({ data: [approved(legacy)] });
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams).toEqual(['ORD-123', 'shipped']);
    expect(f.getUser).not.toHaveBeenCalled();
    expect(f.reads.some(read => read.table === 'countries')).toBe(false);
  });

  it.each(['USD', 'GBP', 'CAD', 'NGN'])('formats exact authoritative %s and zero total', async currency => {
    const f = fixture(); f.country.currency_code = currency; f.order.total_amount = 0;
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams[4]).toBe(formatCurrencyCode(0, currency));
  });

  it('accepts independently verified guest phone when its Auth email account has no phone', async () => {
    const f = fixture(); f.order.channel = 'web'; f.user.phone = null; f.user.phone_confirmed_at = null;
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams).toHaveLength(5);
    expect(f.reads.filter(read => read.table === 'web_checkout_tokens').every(read => read.filters.business_id === 'shop' && read.filters.order_id === 'order')).toBe(true);
  });

  it.each(['missing-order-user', 'missing-auth-user', 'foreign-auth-user'])('withholds the full guest contract despite a matching verified token when %s', async problem => {
    const f = fixture(); f.order.channel = 'web'; f.user.phone = null; f.user.phone_confirmed_at = null;
    if (problem === 'missing-order-user') f.order.user_id = null;
    if (problem === 'missing-auth-user') f.getUser.mockResolvedValue({ data: { user: null }, error: null });
    if (problem === 'foreign-auth-user') f.user.id = 'other-user';
    expect((await prepareOrderStatusNotice(f.db, scope))?.template).toBeNull();
    expect(f.reads.some(read => read.table === 'web_checkout_tokens' || read.table === 'web_order_tenders')).toBe(false);
  });

  it('accepts an authenticated legacy web order with its own verified phone when no guest token is present', async () => {
    const f = fixture(); f.order.channel = 'web'; f.legacyWebContact.available = false;
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams).toHaveLength(5);
    f.user.phone_confirmed_at = null;
    expect((await prepareOrderStatusNotice(f.db, scope))?.template).toBeNull();
  });

  it('prefers the exact managed web tender and denies a conflicting tender instead of falling back to an old token', async () => {
    const f = fixture(); f.order.channel = 'web'; f.user.phone = null; f.user.phone_confirmed_at = null;
    f.tender.data = { business_id: 'shop', order_id: 'order', customer_user_id: 'user', verified_phone: '+2348010000000' };
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams).toHaveLength(5);
    expect(f.reads.some(read => read.table === 'web_checkout_tokens')).toBe(false);
    f.tender.data.verified_phone = '+2348020000000';
    expect((await prepareOrderStatusNotice(f.db, scope))?.template).toBeNull();
  });

  it.each(['wrong-phone', 'unverified', 'missing-owner', 'wrong-token', 'unused-token', 'rotated-guest', 'unknown-currency', 'unknown-total'])('withholds full details for %s', async problem => {
    const f = fixture();
    if (problem === 'wrong-phone') f.user.phone = '2348020000000';
    if (problem === 'unverified') f.user.phone_confirmed_at = null;
    if (problem === 'missing-owner') f.order.user_id = null;
    if (problem === 'wrong-token') { f.order.channel = 'web'; f.token.business_id = 'other'; }
    if (problem === 'unused-token') { f.order.channel = 'web'; f.token.used_at = null; }
    if (problem === 'rotated-guest') { f.order.channel = 'web'; f.user.phone = '2348020000000'; }
    if (problem === 'unknown-currency') f.country.currency_code = '';
    if (problem === 'unknown-total') f.order.total_amount = null;
    const result = await prepareOrderStatusNotice(f.db, scope);
    expect(result).not.toBeNull(); // Existing nonfinancial fallback remains available on this current sender.
    expect(result?.template).toBeNull();
  });

  it.each(['pending', 'wrong-category', 'wrong-locale', 'named', 'extra-component', 'malformed', 'duplicate', 'timeout'])('won’t guess a variant from %s provider evidence', async problem => {
    const f = fixture(); const row = approved(full);
    if (problem === 'pending') f.inventory.mockResolvedValue({ data: [{ ...row, status: 'PENDING' }] });
    if (problem === 'wrong-category') f.inventory.mockResolvedValue({ data: [{ ...row, category: 'MARKETING' }] });
    if (problem === 'wrong-locale') f.inventory.mockResolvedValue({ data: [{ ...row, language: 'en' }] });
    if (problem === 'named') f.inventory.mockResolvedValue({ data: [{ ...row, parameter_format: 'NAMED' }] });
    if (problem === 'extra-component') f.inventory.mockResolvedValue({ data: [{ ...row, components: [...row.components, { type: 'FOOTER', text: 'Extra' }] }] });
    if (problem === 'malformed') f.inventory.mockResolvedValue({ data: null });
    if (problem === 'duplicate') f.inventory.mockResolvedValue({ data: [row, { ...row, id: '2' }] });
    if (problem === 'timeout') f.inventory.mockRejectedValue(new Error('timeout'));
    const result = await prepareOrderStatusNotice(f.db, scope);
    expect(result).not.toBeNull();
    expect(result?.template).toBeNull();
    expect(f.sender.sendTemplate).not.toHaveBeenCalled();
  });

  it.each(['wrong-pointer', 'foreign-own', 'invalid-id', 'expired', 'missing-own-key', 'hosted-mismatch'])('refuses both WhatsApp paths for %s', async problem => {
    const f = fixture();
    if (problem === 'wrong-pointer') f.business.assigned_channel_id = 'other';
    if (problem === 'foreign-own') Object.assign(f.channel, { channel_type: 'dedicated', connection_method: 'waaiio_hosted', business_id: 'other' });
    if (problem === 'invalid-id') f.channel.waba_id = '123/other';
    if (problem === 'expired') f.channel.meta_token_expires_at = '2020-01-01';
    if (problem === 'missing-own-key') Object.assign(f.channel, { channel_type: 'dedicated', connection_method: 'embedded_signup', business_id: 'shop' });
    if (problem === 'hosted-mismatch') Object.assign(f.channel, { channel_type: 'dedicated', connection_method: 'waaiio_hosted', business_id: 'shop', waba_id: '999' });
    expect(await prepareOrderStatusNotice(f.db, scope)).toBeNull();
    expect(f.inventory).not.toHaveBeenCalled();
  });

  it('accepts historic shared transport and explicitly bound hosted transport', async () => {
    const f = fixture(); f.channel.business_id = 'historic';
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams).toHaveLength(5);
    Object.assign(f.channel, { business_id: 'shop', channel_type: 'dedicated', connection_method: 'waaiio_hosted' });
    expect((await prepareOrderStatusNotice(f.db, scope))?.template?.templateParams).toHaveLength(5);
  });

  it.each(['route', 'credential', 'phone', 'currency', 'total'])('rechecks changed %s after inventory and before the claim barrier', async problem => {
    const f = fixture();
    const mutate = () => {
      if (problem === 'route') f.business.assigned_channel_id = 'other';
      if (problem === 'credential') f.channel.meta_access_token = 'new-key';
      if (problem === 'phone') f.order.delivery_phone = '+2348020000000';
      if (problem === 'currency') f.country.currency_code = 'USD';
      if (problem === 'total') f.order.total_amount = 20;
    };
    const notice = await prepareOrderStatusNotice(f.db, scope);
    expect(notice?.template).not.toBeNull();
    mutate();
    expect(await revalidateOrderStatusNotice(f.db, notice!)).toBe(false);
    expect(f.inventory).toHaveBeenCalledOnce(); // Revalidation itself is read-only against application authority.
  });

  it.each(['route', 'credential', 'phone', 'total'])('refuses stale %s changed during the final asynchronous proof read', async changed => {
    const f = fixture();
    const notice = await prepareOrderStatusNotice(f.db, scope);
    expect(notice?.template).not.toBeNull();
    f.getUser.mockImplementationOnce(async () => {
      if (changed === 'route') f.business.assigned_channel_id = 'other';
      if (changed === 'credential') f.channel.meta_access_token = 'rotated-key';
      if (changed === 'phone') f.order.delivery_phone = '+2348020000000';
      if (changed === 'total') f.order.total_amount = 999;
      return { data: { user: { ...f.user } }, error: null };
    });
    expect(await revalidateOrderStatusNotice(f.db, notice!)).toBe(false);
    expect(f.inventory).toHaveBeenCalledOnce();
    expect(f.sender.sendTemplate).not.toHaveBeenCalled();
    expect(f.sender.sendText).not.toHaveBeenCalled();
  });

  it.each(['carrier', 'trackingNumber'])('denies a legacy tracking notice when its requested %s is not persisted', async changed => {
    const f = fixture(); f.inventory.mockResolvedValue({ data: [approved(legacy)] });
    const tracking = { carrier: 'DHL', trackingNumber: 'TRACK' };
    if (changed === 'carrier') f.order.shipping_carrier = 'Other';
    else f.order.tracking_number = 'NEW';
    expect(await prepareOrderStatusNotice(f.db, { ...scope, tracking })).toBeNull();
    expect(f.inventory).not.toHaveBeenCalled();
  });

  it('refuses the old recipient if the order changes during provider inventory', async () => {
    const f = fixture();
    f.inventory.mockImplementationOnce(async () => {
      f.order.delivery_phone = '+2348020000000';
      return { data: [approved(full)] };
    });
    expect(await prepareOrderStatusNotice(f.db, scope)).toBeNull();
    expect(f.sender.sendTemplate).not.toHaveBeenCalled();
    expect(f.sender.sendText).not.toHaveBeenCalled();
  });

  it.each(['sender', 'recipient'])('refuses service fallback when %s changes during asynchronous window proof', async changed => {
    const f = fixture(); f.window.open = true;
    const notice = await prepareOrderStatusNotice(f.db, scope);
    expect(notice?.template).not.toBeNull();
    f.window.onRead = () => {
      if (changed === 'sender') f.business.assigned_channel_id = 'other';
      else f.order.delivery_phone = '+2348020000000';
    };
    expect(await canSendOrderStatusText(f.db, notice!)).toBe(false);
    expect(f.sender.sendText).not.toHaveBeenCalled();
  });
});
