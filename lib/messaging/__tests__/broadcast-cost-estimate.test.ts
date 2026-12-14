import { describe, it, expect } from 'vitest';
import { estimateBroadcastCost } from '@/lib/messaging/broadcast-cost-estimate';

/**
 * #1358 — the merchant WhatsApp broadcast estimate must match the authoritative
 * charge: per M461, authorize_message_send prices by the BUSINESS country and
 * currency (not the recipient's), one rate × recipient count. Rate resolution is
 * rates[businessCountry][category] → ['*'] → the bucket default; a business
 * country with no/ambiguous currency or no rate yields null ("unavailable").
 */

const pricing = {
  NGN: { rates: { NG: { marketing: 5000, utility: 2000 }, KE: { marketing: 10 } } },
  // US has only a '*' rate; the bucket default is never reached for US.
  USD: { rates: { US: { '*': 120 }, KE: { marketing: 11 } }, default_cost_minor: 999 },
  // GH's country bucket is empty → falls back to the bucket default.
  GHS: { rates: { GH: {} }, default_cost_minor: 300 },
};

describe('estimateBroadcastCost', () => {
  it('prices by business country × recipient count in the business currency', () => {
    expect(estimateBroadcastCost(pricing, 'NG', 'marketing', 3)).toEqual({
      currency: 'NGN', perMessageMinor: 5000, recipients: 3, totalMinor: 15000,
    });
  });

  it('uses the utility rate when category is utility', () => {
    expect(estimateBroadcastCost(pricing, 'NG', 'utility', 2)).toEqual({
      currency: 'NGN', perMessageMinor: 2000, recipients: 2, totalMinor: 4000,
    });
  });

  it('prices every message at the business rate regardless of where recipients are', () => {
    // A Nigerian business messaging anyone is still charged the NG rate in NGN.
    expect(estimateBroadcastCost(pricing, 'NG', 'marketing', 10)!.currency).toBe('NGN');
  });

  it('falls back to the "*" country rate', () => {
    expect(estimateBroadcastCost(pricing, 'US', 'marketing', 4)).toEqual({
      currency: 'USD', perMessageMinor: 120, recipients: 4, totalMinor: 480,
    });
  });

  it('falls back to the bucket default when the country rate is empty', () => {
    expect(estimateBroadcastCost(pricing, 'GH', 'marketing', 5)).toEqual({
      currency: 'GHS', perMessageMinor: 300, recipients: 5, totalMinor: 1500,
    });
  });

  it('returns null when the business country has no priced currency', () => {
    expect(estimateBroadcastCost(pricing, 'GB', 'marketing', 3)).toBeNull();
  });

  it('returns null when the business country is in two currency buckets (ambiguous)', () => {
    expect(estimateBroadcastCost(pricing, 'KE', 'marketing', 3)).toBeNull();
  });

  it('returns null when the business country is unknown', () => {
    expect(estimateBroadcastCost(pricing, null, 'marketing', 3)).toBeNull();
  });

  it('returns null when pricing is absent', () => {
    expect(estimateBroadcastCost({}, 'NG', 'marketing', 3)).toBeNull();
  });

  it('is zero for no recipients but still priced', () => {
    expect(estimateBroadcastCost(pricing, 'NG', 'marketing', 0)).toEqual({
      currency: 'NGN', perMessageMinor: 5000, recipients: 0, totalMinor: 0,
    });
  });
});
