import { describe, it, expect } from 'vitest';
import {
  computeCustomerFee,
  estimateGatewayFeeMinor,
  gatewayPriceProblem,
  type GatewayPrice,
} from '@/lib/payments/customerFee';

/**
 * The pass-on payment fee calculator (F9, F10, F11; S4, S20).
 *
 * Every figure here is in abstract minor units with a SYNTHETIC gateway price. No real gateway
 * price, country, currency or plan rate appears in this repository: this is a public repository
 * and those figures are commercially confidential. The approved contract's own worked table was
 * reproduced to the minor unit against this same arithmetic outside the repository; see the PR
 * description for where that check is recorded.
 *
 * What is proved: the line covers the charge on itself, Waaiio's fee is never part of what the
 * percentage is charged on, one rounding unit less always falls short, the shop is never left
 * with less than the goods amount, and no input can make the function throw.
 */

/** 2% + 50 units, the flat part waived under 1,000 units, the whole fee capped at 800 units. */
const PRICE_A: GatewayPrice = {
  percentage: 2,
  flatMinor: 5_000,
  flatWaivedBelowMinor: 100_000,
  capMinor: 80_000,
};

/** 3% of everything: no flat part, no ceiling. */
const PRICE_B: GatewayPrice = {
  percentage: 3,
  flatMinor: 0,
  flatWaivedBelowMinor: 0,
  capMinor: null,
};

/** A gateway that costs nothing. */
const PRICE_FREE: GatewayPrice = {
  percentage: 0,
  flatMinor: 0,
  flatWaivedBelowMinor: 0,
  capMinor: null,
};

const ok = (
  goodsMinor: number,
  platformFeeMinor: number,
  gatewayPrice: GatewayPrice,
  roundingUnitMinor = 100,
) => {
  const r = computeCustomerFee({ goodsMinor, platformFeeMinor, gatewayPrice, roundingUnitMinor });
  if (!r.ok) throw new Error(`expected a fee line, got ${r.code}`);
  return r;
};

describe('estimateGatewayFeeMinor', () => {
  it('rounds the percentage part to the nearest minor unit, halves up', () => {
    // 2% of 1,275 is 25.5 minor units exactly → 26; 2% of 1,225 is 24.5 → 25.
    expect(estimateGatewayFeeMinor(1_275, { ...PRICE_B, percentage: 2 })).toBe(26);
    expect(estimateGatewayFeeMinor(1_225, { ...PRICE_B, percentage: 2 })).toBe(25);
    // An exact figure is untouched: 2% of 125,000 is 2,500.
    expect(estimateGatewayFeeMinor(125_000, { ...PRICE_B, percentage: 2 })).toBe(2_500);
  });

  it('waives the flat part strictly below the threshold, and charges it at the threshold', () => {
    expect(estimateGatewayFeeMinor(99_999, PRICE_A)).toBe(2_000);
    expect(estimateGatewayFeeMinor(100_000, PRICE_A)).toBe(2_000 + 5_000);
  });

  it('applies the ceiling last, after the percentage and the flat part', () => {
    expect(estimateGatewayFeeMinor(10_000_000, PRICE_A)).toBe(80_000);
  });

  it('is zero at or below zero', () => {
    expect(estimateGatewayFeeMinor(0, PRICE_A)).toBe(0);
    expect(estimateGatewayFeeMinor(-1, PRICE_A)).toBe(0);
  });
});

describe('gatewayPriceProblem', () => {
  it('accepts a usable price', () => {
    expect(gatewayPriceProblem(PRICE_A)).toBeNull();
    expect(gatewayPriceProblem(PRICE_B)).toBeNull();
    expect(gatewayPriceProblem(PRICE_FREE)).toBeNull();
  });

  it('refuses a percentage of 100 or more, which has no answer', () => {
    // The line would have to cover a charge as large as itself, so no amount ever suffices.
    expect(gatewayPriceProblem({ ...PRICE_B, percentage: 100 })).toMatch(/under 100/);
    expect(gatewayPriceProblem({ ...PRICE_B, percentage: 150 })).toMatch(/under 100/);
  });

  it('refuses a negative percentage, more than three decimal places, and fractional units', () => {
    expect(gatewayPriceProblem({ ...PRICE_B, percentage: -1 })).toMatch(/between 0 and under 100/);
    expect(gatewayPriceProblem({ ...PRICE_B, percentage: 1.2345 })).toMatch(/three decimal places/);
    expect(gatewayPriceProblem({ ...PRICE_B, flatMinor: 1.5 })).toMatch(/flat part/);
    expect(gatewayPriceProblem({ ...PRICE_B, flatWaivedBelowMinor: -1 })).toMatch(/threshold/);
    expect(gatewayPriceProblem({ ...PRICE_B, capMinor: 1.5 })).toMatch(/cap/);
  });

  it('refuses anything that is not an object', () => {
    for (const bad of [null, undefined, 0, 'x', []]) {
      expect(gatewayPriceProblem(bad)).not.toBeNull();
    }
  });
});

describe('computeCustomerFee — the line covers both fees (F9, F10, F11)', () => {
  it('covers the gateway charge on the whole total, including on the line itself', () => {
    const r = ok(1_000_000, 0, PRICE_A);
    expect(r).toEqual({
      ok: true,
      customerFeeMinor: 25_600,
      totalMinor: 1_025_600,
      gatewayFeeMinor: 25_512,
      shopKeepsMinor: 1_000_088,
    });
    // The naive line — the charge on the goods alone — would have left the shop short.
    expect(estimateGatewayFeeMinor(1_000_000, PRICE_A)).toBeLessThan(r.customerFeeMinor);
  });

  it("adds Waaiio's fee without charging the gateway percentage twice over it (F11)", () => {
    const none = ok(1_000_000, 0, PRICE_A);
    const small = ok(1_000_000, 10_000, PRICE_A);
    const large = ok(1_000_000, 30_000, PRICE_A);
    expect(small.customerFeeMinor).toBe(35_800);
    expect(large.customerFeeMinor).toBe(56_200);
    // Waaiio's fee enters the line once, plus only the gateway's charge on that extra slice —
    // never a percentage of Waaiio's fee charged by Waaiio again.
    expect(small.customerFeeMinor - none.customerFeeMinor).toBeLessThan(10_000 * 1.03);
    expect(large.customerFeeMinor - none.customerFeeMinor).toBeLessThan(30_000 * 1.03);
  });

  it('leaves the shop at least the goods amount on every combination', () => {
    for (const price of [PRICE_A, PRICE_B, PRICE_FREE]) {
      for (const goods of [1, 999, 50_000, 94_000, 99_000, 100_000, 1_000_000, 5_000_000]) {
        for (const platform of [0, 1, 7_777, 30_000]) {
          for (const unit of [1, 5, 100]) {
            const r = ok(goods, platform, price, unit);
            expect(r.shopKeepsMinor).toBeGreaterThanOrEqual(goods);
            expect(r.totalMinor).toBe(goods + r.customerFeeMinor);
            expect(r.customerFeeMinor % unit).toBe(0);
          }
        }
      }
    }
  });

  it('is the smallest line that works: one rounding unit less always falls short', () => {
    for (const price of [PRICE_A, PRICE_B]) {
      for (const goods of [999, 50_000, 99_000, 1_000_000]) {
        for (const platform of [0, 10_000]) {
          for (const unit of [1, 100]) {
            const r = ok(goods, platform, price, unit);
            const shorter = r.customerFeeMinor - unit;
            if (shorter < 0) continue;
            const keptWithShorter =
              goods + shorter - estimateGatewayFeeMinor(goods + shorter, price) - platform;
            expect(keptWithShorter).toBeLessThan(goods);
          }
        }
      }
    }
  });

  it('never hands the shop a whole rounding unit of extra (F10)', () => {
    for (const unit of [1, 5, 100, 1_000]) {
      for (const goods of [999, 50_000, 99_000, 1_000_000]) {
        const r = ok(goods, 10_000, PRICE_A, unit);
        expect(r.shopKeepsMinor - goods).toBeLessThan(unit);
      }
    }
  });

  it('rounds up to the rounding unit, so a different unit changes only the extra', () => {
    const exact = ok(100_000, 0, PRICE_B, 1);
    const rounded = ok(100_000, 0, PRICE_B, 100);
    expect(exact.customerFeeMinor).toBe(3_093);
    expect(exact.shopKeepsMinor).toBe(100_000); // to the minor unit, nothing over
    expect(rounded.customerFeeMinor).toBe(3_100);
    expect(rounded.shopKeepsMinor).toBe(100_007);
  });
});

describe('computeCustomerFee — the awkward points of the price', () => {
  it('handles a line that pushes the total over the flat-part threshold', () => {
    // The charge on the goods alone waives the flat part; the line then carries the total over
    // the threshold, so the flat part applies and the line has to grow to cover it too.
    const below = ok(94_000, 0, PRICE_A);
    expect(below.totalMinor).toBeLessThan(PRICE_A.flatWaivedBelowMinor);
    expect(below.customerFeeMinor).toBe(2_000);

    const crosses = ok(99_000, 0, PRICE_A);
    expect(crosses.totalMinor).toBeGreaterThanOrEqual(PRICE_A.flatWaivedBelowMinor);
    expect(crosses.customerFeeMinor).toBe(7_200);
    expect(crosses.shopKeepsMinor).toBeGreaterThanOrEqual(99_000);
  });

  it('stops at the ceiling: a large sale pays the capped charge and nothing more', () => {
    const r = ok(5_000_000, 0, PRICE_A);
    expect(r.customerFeeMinor).toBe(80_000);
    expect(r.gatewayFeeMinor).toBe(80_000);
    expect(r.shopKeepsMinor).toBe(5_000_000);
    // Ten times the sale still pays the same capped line.
    expect(ok(10_000_000, 0, PRICE_A).customerFeeMinor).toBe(80_000);
  });

  it('charges nothing when the gateway and Waaiio both cost nothing', () => {
    const r = ok(1_000_000, 0, PRICE_FREE);
    expect(r.customerFeeMinor).toBe(0);
    expect(r.totalMinor).toBe(1_000_000);
    expect(r.shopKeepsMinor).toBe(1_000_000);
  });

  it("charges only Waaiio's fee when the gateway costs nothing", () => {
    expect(ok(1_000_000, 2_500, PRICE_FREE).customerFeeMinor).toBe(2_500);
  });

  it('has no line when there is nothing left to pay (F13, F23)', () => {
    const r = ok(0, 0, PRICE_A);
    expect(r).toEqual({
      ok: true,
      customerFeeMinor: 0,
      totalMinor: 0,
      gatewayFeeMinor: 0,
      shopKeepsMinor: 0,
    });
  });
});

describe('computeCustomerFee — failure codes, and it never throws (F14, S26)', () => {
  it('reports a missing setting rather than guessing', () => {
    expect(computeCustomerFee(null)).toEqual({ ok: false, code: 'setting_missing' });
    expect(computeCustomerFee(undefined)).toEqual({ ok: false, code: 'setting_missing' });
    expect(
      computeCustomerFee({
        goodsMinor: 1_000,
        platformFeeMinor: 0,
        gatewayPrice: null as unknown as GatewayPrice,
        roundingUnitMinor: 100,
      }),
    ).toEqual({ ok: false, code: 'setting_missing' });
  });

  it('reports an invalid setting for a bad price, rounding unit or amount', () => {
    const base = { goodsMinor: 1_000, platformFeeMinor: 0, roundingUnitMinor: 100 };
    const invalid = [
      { ...base, gatewayPrice: { ...PRICE_B, percentage: 100 } },
      { ...base, gatewayPrice: { ...PRICE_B, percentage: -1 } },
      { ...base, gatewayPrice: {} as unknown as GatewayPrice },
      { ...base, gatewayPrice: PRICE_A, roundingUnitMinor: 0 },
      { ...base, gatewayPrice: PRICE_A, roundingUnitMinor: -100 },
      { ...base, gatewayPrice: PRICE_A, roundingUnitMinor: 1.5 },
      { ...base, gatewayPrice: PRICE_A, goodsMinor: -1 },
      { ...base, gatewayPrice: PRICE_A, goodsMinor: 1.5 },
      { ...base, gatewayPrice: PRICE_A, goodsMinor: Number.NaN },
      { ...base, gatewayPrice: PRICE_A, goodsMinor: Number.POSITIVE_INFINITY },
      { ...base, gatewayPrice: PRICE_A, platformFeeMinor: -1 },
      { ...base, gatewayPrice: PRICE_A, platformFeeMinor: 0.5 },
    ];
    for (const input of invalid) {
      expect(computeCustomerFee(input)).toEqual({ ok: false, code: 'setting_invalid' });
    }
  });

  it('refuses an amount too large for exact arithmetic instead of returning a wrong figure', () => {
    expect(
      computeCustomerFee({
        goodsMinor: 9_000_000_001,
        platformFeeMinor: 0,
        gatewayPrice: PRICE_A,
        roundingUnitMinor: 100,
      }),
    ).toEqual({ ok: false, code: 'setting_invalid' });
  });

  it('never throws, whatever it is handed', () => {
    const junk: unknown[] = [
      null,
      undefined,
      0,
      'x',
      [],
      {},
      { goodsMinor: 'x', platformFeeMinor: 'y', gatewayPrice: 'z', roundingUnitMinor: 'w' },
      { goodsMinor: 1, platformFeeMinor: 1, gatewayPrice: PRICE_A, roundingUnitMinor: 1 },
    ];
    for (const input of junk) {
      expect(() =>
        computeCustomerFee(input as Parameters<typeof computeCustomerFee>[0]),
      ).not.toThrow();
    }
  });

  it('returns amounts only — nothing that could carry a customer detail (S20)', () => {
    const r = ok(1_000_000, 10_000, PRICE_A);
    expect(Object.keys(r).sort()).toEqual([
      'customerFeeMinor',
      'gatewayFeeMinor',
      'ok',
      'shopKeepsMinor',
      'totalMinor',
    ]);
    for (const [key, value] of Object.entries(r)) {
      if (key === 'ok') continue;
      expect(typeof value).toBe('number');
    }
  });
});
