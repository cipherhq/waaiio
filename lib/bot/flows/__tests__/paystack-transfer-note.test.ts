/**
 * Owner 2026-12-09 decision 2 ("Yes, use that line"): the exact English line under a
 * Paystack pay link, shown wherever the customer reads English copy.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('@/lib/payments/gateway-resolver', () => ({ resolveCountryGateway: (...a: unknown[]) => resolve(...a) }));

import { PAYSTACK_PAY_LINK_TRANSFER_LINE, paystackPayLinkTransferNote } from '../shared/paystack-transfer-note';

const db = {} as never;
beforeEach(() => { resolve.mockReset(); resolve.mockResolvedValue({ gateway: 'paystack', currency: 'NGN' }); });

describe('paystackPayLinkTransferNote', () => {
  it('is the Owner-approved text, word for word', () => {
    expect(PAYSTACK_PAY_LINK_TRANSFER_LINE).toBe("Pay by card or bank transfer. Either way, it's confirmed automatically.");
  });

  it.each([[undefined], ['en'], ['tw'], ['fr'], ['es']])('shown for English copy readers (%s)', async lang => {
    expect(await paystackPayLinkTransferNote(db, 'NG', lang)).toBe(PAYSTACK_PAY_LINK_TRANSFER_LINE);
  });

  // ha is now certified (no certified Hausa transfer-note translation yet), so like pcm/yo/ig it reads
  // its own copy and the English line is not shown — readsEnglishCopy('ha') is false.
  it.each(['pcm', 'yo', 'ig', 'ha'])('not shown in certified %s copy', async lang => {
    expect(await paystackPayLinkTransferNote(db, 'NG', lang)).toBe('');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('not shown when the country is not on Paystack, or the lookup fails', async () => {
    resolve.mockResolvedValueOnce({ gateway: 'stripe', currency: 'USD' });
    expect(await paystackPayLinkTransferNote(db, 'US', 'en')).toBe('');
    resolve.mockRejectedValueOnce(new Error('down'));
    expect(await paystackPayLinkTransferNote(db, 'NG', 'en')).toBe('');
  });
});
