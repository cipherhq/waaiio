/**
 * Own-number S4 part C (points 15 and 24; contract C2, interpretations I8 and I9): the real
 * checkConversationLimit, on an in-memory database.
 *
 *   used = total minus own (own-number conversations never count, even after leaving)
 *   a shop on its own number now is not limited; read only when over the limit, from the live row
 *   not exempt: shared, waaiio_hosted, null method, no key, blank key, no phone id, another shop's row,
 *   inactive row, pointer moved off a left row, wa_method alone
 *   a failed or throwing own-number read keeps the limit and never reaches the allow-on-error answer
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { limitDb, limitTables, OVER_LIMIT } from './helpers/own-number-limit-db';

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: vi.fn(async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } })),
}));

import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { loadPlatformSettings } from '@/lib/platformSettings';

const SHOP = 'shop-583';

beforeEach(() => vi.clearAllMocks());

describe('used = total minus own', () => {
  it('own-number conversations do not count: 250 total, 100 own is 150 used on a 200 limit', async () => {
    const { client, reads } = limitDb(limitTables(SHOP, 'shared', { usage: { conversation_count: 250, own_number_conversation_count: 100 } }));
    const r = await checkConversationLimit(client, SHOP);
    expect(r).toMatchObject({ allowed: true, used: 150, limit: 200, remaining: 50 });
    expect(r.ownNumber).toBeUndefined();
    expect(reads).not.toContain('whatsapp_channels');
  });

  it('a shop that left its own number mid-month keeps its own count out: 260 total, 100 own, now shared, is allowed', async () => {
    const { client } = limitDb(limitTables(SHOP, 'shared', { usage: { conversation_count: 260, own_number_conversation_count: 100 } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: true, used: 160 });
  });

  it('after leaving, shared conversations over the limit block again', async () => {
    const { client } = limitDb(limitTables(SHOP, 'shared', { usage: { conversation_count: 320, own_number_conversation_count: 100 } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: false, used: 220, limit: 200 });
  });

  it('a row without the new count (old schema shape) counts everything, as today', async () => {
    const { client } = limitDb(limitTables(SHOP, 'shared', { usage: { conversation_count: 199, own_number_conversation_count: undefined } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: true, used: 199 });
  });

  it('used never goes below zero', async () => {
    const { client } = limitDb(limitTables(SHOP, 'shared', { usage: { conversation_count: 5, own_number_conversation_count: 9 } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: true, used: 0, remaining: 200 });
  });

  it('under the limit the own-number read is not made', async () => {
    const { client, reads } = limitDb(limitTables(SHOP, 'own', { usage: { conversation_count: 10 } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: true, used: 10 });
    expect(reads).not.toContain('whatsapp_channels');
  });
});

describe('over the limit', () => {
  it('shared shop: blocked', async () => {
    const { client, reads } = limitDb(limitTables(SHOP, 'shared'));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: false, used: OVER_LIMIT, limit: 200 });
    expect(reads).toContain('whatsapp_channels');
  });

  it('shop on its own number: allowed, marked ownNumber, counts kept', async () => {
    const { client } = limitDb(limitTables(SHOP, 'own'));
    expect(await checkConversationLimit(client, SHOP)).toEqual({
      allowed: true, ownNumber: true, tier: 'free', used: OVER_LIMIT, limit: 200, remaining: 0,
    });
  });

  it('own number through whatsapp_channel_id when assigned_channel_id is empty: allowed', async () => {
    const { client } = limitDb(limitTables(SHOP, 'own', { shop: { assigned_channel_id: null, whatsapp_channel_id: 'chan-own-' + SHOP } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: true, ownNumber: true });
  });

  it('the executor\'s known tier path is exempt too', async () => {
    const { client } = limitDb(limitTables(SHOP, 'own', { usage: { conversation_count: 5000 } }));
    expect(await checkConversationLimit(client, SHOP, 'business')).toMatchObject({ allowed: true, ownNumber: true, limit: 5000 });
  });

  const notExempt: Array<[string, Parameters<typeof limitTables>[2]]> = [
    ['waaiio_hosted', { channel: { connection_method: 'waaiio_hosted' } }],
    ['null method', { channel: { connection_method: null } }],
    ['transfer method', { channel: { connection_method: 'transfer' } }],
    ['shared row type', { channel: { channel_type: 'shared' } }],
    ['own row without a key', { channel: { meta_access_token: null } }],
    ['own row with a blank key', { channel: { meta_access_token: '   ' } }],
    ['own row without a phone id', { channel: { phone_number_id: null } }],
    ['another shop\'s row', { channel: { business_id: 'other-shop' } }],
    ['inactive (retired) row', { channel: { is_active: false } }],
    ['left: pointer back on shared, old own row still active with its key', { shop: { assigned_channel_id: 'chan-shared' } }],
    ['no channel pointer at all', { shop: { assigned_channel_id: null, whatsapp_channel_id: null } }],
    ['wa_method says transfer but the pointer is shared', { shop: { assigned_channel_id: 'chan-shared', wa_method: 'transfer' } }],
  ];
  it.each(notExempt)('not exempt: %s', async (_name, over) => {
    const { client } = limitDb(limitTables(SHOP, 'own', over));
    const r = await checkConversationLimit(client, SHOP);
    expect(r).toMatchObject({ allowed: false, used: OVER_LIMIT });
    expect(r.ownNumber).toBeUndefined();
  });

  it('own-number read returns an error on the shop: blocked', async () => {
    // The first businesses read (tier) must succeed, so fail only the channel pointer read.
    const tables = limitTables(SHOP, 'own');
    const { client } = limitDb(tables, { failTable: 'whatsapp_channels' });
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: false, used: OVER_LIMIT, limit: 200 });
  });

  it('own-number read throws: blocked, not the allow-on-error answer', async () => {
    const { client } = limitDb(limitTables(SHOP, 'own'), { throwTable: 'whatsapp_channels' });
    const r = await checkConversationLimit(client, SHOP);
    expect(r).toMatchObject({ allowed: false, used: OVER_LIMIT, limit: 200 });
    expect(r.tier).not.toBe('unknown');
  });

  it('the caller cannot claim the exemption: an unknown tier string still uses the shop\'s live row', async () => {
    const { client } = limitDb(limitTables(SHOP, 'shared'));
    expect(await checkConversationLimit(client, SHOP, 'own_number' as string)).toMatchObject({ allowed: false });
  });
});

describe('other answers unchanged (C5)', () => {
  it('a failure before the count is still allow-on-error, as today', async () => {
    vi.mocked(loadPlatformSettings).mockRejectedValueOnce(new Error('settings down'));
    const { client } = limitDb(limitTables(SHOP, 'shared'));
    expect(await checkConversationLimit(client, SHOP)).toEqual({ allowed: true, tier: 'unknown', used: 0, limit: 999999, remaining: 999999 });
  });

  it('growth limit from settings is used for a shared shop', async () => {
    const { client } = limitDb(limitTables(SHOP, 'shared', { shop: { subscription_tier: 'growth' }, usage: { conversation_count: 999 } }));
    expect(await checkConversationLimit(client, SHOP)).toMatchObject({ allowed: true, tier: 'growth', used: 999, limit: 1000, remaining: 1 });
  });
});
