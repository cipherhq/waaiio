import { describe, it, expect } from 'vitest';
import { estimateBroadcastCost } from '@/lib/messaging/broadcast-cost-estimate';

/**
 * #1358 — the WhatsApp broadcast cost estimate must match the authoritative
 * per-recipient charge: cost by recipient country → the single currency bucket
 * whose rates[country] exists → rates[country][category], then ['*'], then the
 * bucket default; grouped (summed) per currency; unresolvable / unpriced /
 * ambiguous-currency recipients counted separately, never folded into a total.
 */

// Minimal stand-in for the one query estimateBroadcastCost runs:
// platform_config_versions.select().lte().order().limit().maybeSingle().
function fakeDb(snapshot: unknown, opts: { error?: boolean } = {}) {
  const chain = {
    select: () => chain,
    lte: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: async () =>
      opts.error ? { data: null, error: { message: 'boom' } } : { data: { config_snapshot: snapshot }, error: null },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from: () => chain } as any;
}

const snapshot = {
  messaging_pricing: {
    // NG priced explicitly per category.
    NGN: { rates: { NG: { marketing: 5000, utility: 2000 }, KE: { marketing: 10 } } },
    // US has only a '*' rate; a bucket default is never reached for US.
    USD: { rates: { US: { '*': 120 }, KE: { marketing: 11 } }, default_cost_minor: 999 },
    // GH's country bucket is empty → falls back to the bucket default.
    GHS: { rates: { GH: {} }, default_cost_minor: 300 },
  },
};

// Valid E.164 numbers (no leading +; the resolver adds it).
const NG = '2348031234567';
const US = '12123456789';
const GH = '233241234567';
const GB = '447911123456'; // valid, but not in pricing → unpriced
const KE = '254712345678'; // priced in TWO currency buckets → ambiguous → unpriced

describe('estimateBroadcastCost', () => {
  it('sums marketing rate per currency for same-country recipients', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot), [NG, NG], 'marketing');
    expect(r).toEqual({ byCurrency: [{ currency: 'NGN', amountMinor: 10000, recipients: 2 }], unpriced: 0 });
  });

  it('uses the utility rate when category is utility', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot), [NG], 'utility');
    expect(r).toEqual({ byCurrency: [{ currency: 'NGN', amountMinor: 2000, recipients: 1 }], unpriced: 0 });
  });

  it('groups by currency, using the "*" and default fallbacks, sorted by currency', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot), [NG, US, GH], 'marketing');
    expect(r).toEqual({
      byCurrency: [
        { currency: 'GHS', amountMinor: 300, recipients: 1 },
        { currency: 'NGN', amountMinor: 5000, recipients: 1 },
        { currency: 'USD', amountMinor: 120, recipients: 1 },
      ],
      unpriced: 0,
    });
  });

  it('counts unpriced, unresolvable and ambiguous-currency recipients, never in a total', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot), [GB, 'not-a-number', KE], 'marketing');
    expect(r).toEqual({ byCurrency: [], unpriced: 3 });
  });

  it('mixes priced and unpriced in one pass', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot), [NG, GB], 'marketing');
    expect(r).toEqual({ byCurrency: [{ currency: 'NGN', amountMinor: 5000, recipients: 1 }], unpriced: 1 });
  });

  it('returns null when the pricing snapshot cannot be read', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot, { error: true }), [NG], 'marketing');
    expect(r).toBeNull();
  });

  it('handles an empty recipient list', async () => {
    const r = await estimateBroadcastCost(fakeDb(snapshot), [], 'marketing');
    expect(r).toEqual({ byCurrency: [], unpriced: 0 });
  });

  it('counts everyone unpriced when pricing is absent', async () => {
    const r = await estimateBroadcastCost(fakeDb({}), [NG, US], 'marketing');
    expect(r).toEqual({ byCurrency: [], unpriced: 2 });
  });
});
