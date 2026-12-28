/**
 * Chargeback pickup (r8, S3/F1): stripeReadList is the Stripe list read the refund
 * and dispute pickup relies on. A non-2xx answer or a body that is not a list throws,
 * so the webhook answers 500 and Stripe sends the event again. Stripe HTTP is synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripeReadList } from '../stripe';

const fetchMock = vi.fn();
beforeEach(() => { vi.stubEnv('STRIPE_SECRET_KEY', 'not-a-real-key'); vi.stubGlobal('fetch', fetchMock); fetchMock.mockReset(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const answer = (ok: boolean, status: number, body: unknown) => fetchMock.mockResolvedValue({ ok, status, json: async () => body });

describe('stripeReadList', () => {
  it('a list answer returns its data, read on Waaiio\'s own key', async () => {
    answer(true, 200, { object: 'list', data: [{ id: 're_1' }] });
    expect(await stripeReadList('/refunds?charge=ch_1&limit=100')).toEqual([{ id: 're_1' }]);
    expect(fetchMock).toHaveBeenCalledWith('https://api.stripe.com/v1/refunds?charge=ch_1&limit=100',
      expect.objectContaining({ headers: { Authorization: 'Bearer not-a-real-key' } }));
  });

  it('a non-2xx answer throws, even with a list-shaped body', async () => {
    answer(false, 500, { object: 'list', data: [] });
    await expect(stripeReadList('/refunds?charge=ch_1')).rejects.toThrow();
    answer(false, 429, { error: { message: 'rate limited' } });
    await expect(stripeReadList('/refunds?charge=ch_1')).rejects.toThrow();
  });

  it('a 2xx body that is not a list throws stripe_list_unavailable', async () => {
    for (const body of [{ object: 'refund', id: 're_1' }, { object: 'list' }, { object: 'list', data: 'x' }, null, { error: { message: 'x' } }]) {
      answer(true, 200, body);
      await expect(stripeReadList('/checkout/sessions?payment_intent=pi_1')).rejects.toThrow('stripe_list_unavailable');
    }
  });

  it('a network failure throws', async () => {
    fetchMock.mockRejectedValue(new Error('socket hang up'));
    await expect(stripeReadList('/refunds?charge=ch_1')).rejects.toThrow('socket hang up');
  });
});
