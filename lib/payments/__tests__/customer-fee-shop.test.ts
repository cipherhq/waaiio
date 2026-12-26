/**
 * The shop's side of the pass-on payment fee (M706): the statement, the route mapping, the
 * currency factors, and the worked example — including the major/minor unit boundary that both
 * reviewers of the calculator named as the most dangerous line in this build.
 *
 * Every figure here is invented. No country's real gateway price, plan rate or example sale
 * appears in this file.
 */

import { describe, it, expect } from 'vitest';
import { COUNTRIES } from '@/lib/constants';
import type { FeeConfigSnapshot } from '@/lib/payments/calculateFee';
import type { CustomerFeeCountry } from '@/lib/payments/customerFeeSettings';
import {
  CUSTOMER_FEE_LOCK_TEXT,
  CUSTOMER_FEE_STATEMENT,
  CUSTOMER_FEE_STATEMENT_VERSION,
  buildCustomerFeeExample,
  customerFeeRouteFor,
  gatewayPriceFromCountry,
  minorUnitsPerMajor,
  type CustomerFeeExampleInputs,
} from '@/lib/payments/customerFeeShop';

/** An invented country, invented price, invented example sale. */
const COUNTRY: CustomerFeeCountry = {
  open: true,
  price: {
    percentage: 2,
    flat_minor: 10_000,
    flat_waived_below_minor: 250_000,
    cap_minor: 200_000,
  },
  rounding_unit_minor: 100,
  example_sale_minor: 500_000,
  routes: { platform: true },
  reading: {
    verdict: 'allowed',
    date_read: '2026-01-01',
    sources: ['An invented rule'],
    reason: 'Invented for this test',
    written_by: 'A tester',
    owner_signed_by: 'A tester',
    owner_signed_at: '2026-01-02',
    review_by: '2026-06-01',
    document: 'invented.md',
    bank_transfer_sentence_allowed: false,
  },
};

/** An invented plan rate: 4% for every tier, with no category rates. */
const SNAPSHOT: FeeConfigSnapshot = {
  pricing_tiers: {
    free: { feePercentage: 4, feeFlat: 0 },
    growth: { feePercentage: 4, feeFlat: 0 },
    business: { feePercentage: 4, feeFlat: 0 },
  },
};

const inputs = (over: Partial<CustomerFeeExampleInputs> = {}): CustomerFeeExampleInputs => ({
  entry: COUNTRY,
  currency: 'NGN',
  tier: 'growth',
  isInTrial: false,
  customFeePercentage: null,
  customFeeFlat: null,
  country: 'ZZ',
  route: 'platform',
  snapshot: SNAPSHOT,
  ...over,
});

describe('the statement that is ticked', () => {
  it('has a version and words that travel together', () => {
    // A stored version is a claim about exactly which words someone agreed to, so neither may
    // change alone. This test is the reminder: changing the text must change the version too.
    expect(CUSTOMER_FEE_STATEMENT_VERSION).toBe(1);
    expect(CUSTOMER_FEE_STATEMENT).toBe(
      'I understand my customers will pay this fee, that they will see it before paying, and that I '
      + 'must return it when I refund them.',
    );
  });

  it('keeps the approved refusal wording for a shop that adds tax (F30)', () => {
    // The one place the words themselves are pinned. Everywhere else asserts against this
    // constant, so the approved sentence lives here and nowhere else. Raised by review on
    // PR #1591, which found it written out by hand in two test files.
    expect(CUSTOMER_FEE_LOCK_TEXT.tax_enabled).toBe(
      'This is not available yet for shops that add tax to their sales.',
    );
  });

  it('gives every lock reason words a shop owner can read', () => {
    for (const [reason, text] of Object.entries(CUSTOMER_FEE_LOCK_TEXT)) {
      expect(text.length, reason).toBeGreaterThan(10);
      // No reason may leak a figure, a rate or a country's state to the shop (S23).
      expect(text, reason).not.toMatch(/\d/);
    }
  });
});

describe('which money route a shop is on', () => {
  it('maps the three routes v1 can reach', () => {
    expect(customerFeeRouteFor('platform')).toBe('platform');
    expect(customerFeeRouteFor('platform_subaccount')).toBe('platform_split');
    expect(customerFeeRouteFor('byo')).toBe('byo');
  });

  it('maps everything else to no route at all', () => {
    // Connect is out of v1 (S16); ambiguous and error must never be read as a known route.
    for (const other of ['connect', 'ambiguous', 'error', '', 'PLATFORM', null, undefined]) {
      expect(customerFeeRouteFor(other), String(other)).toBeNull();
    }
  });
});

describe('minor units per major unit', () => {
  it('knows every currency Waaiio supports', () => {
    // Adding a country without a conversion factor must fail here, not mis-convert someone's
    // money by a hundred times at the first worked example.
    for (const [code, config] of Object.entries(COUNTRIES)) {
      expect(minorUnitsPerMajor(config.currencyCode), `${code} ${config.currencyCode}`)
        .toBeGreaterThan(0);
    }
  });

  it('refuses a currency it does not know', () => {
    for (const unknown of ['ZZZ', '', null, undefined]) {
      expect(minorUnitsPerMajor(unknown), String(unknown)).toBeNull();
    }
  });
});

describe('the worked example', () => {
  it('crosses the major/minor unit boundary exactly once, and correctly', () => {
    const result = buildCustomerFeeExample(inputs());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The decisive assertion. The example sale is 500,000 minor units = 5,000 major units. At the
    // invented 4% plan rate that is 200 major units of Waaiio fee, which is 20,000 minor units.
    // A missing conversion would report 200 — a hundredth of the real figure, and a defect of
    // exactly the shape that reached production in the bank-transfer unit mix-up.
    expect(result.platformFeeMinor).toBe(20_000);
    expect(result.platformFeeMinor).not.toBe(200);
  });

  it('works the whole example out to the minor unit', () => {
    const result = buildCustomerFeeExample(inputs());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result).toMatchObject({
      goodsMinor: 500_000,
      customerFeeMinor: 40_900,
      totalMinor: 540_900,
      platformFeeMinor: 20_000,
      gatewayFeeMinor: 20_818,
      shopKeepsMinor: 500_082,
    });
  });

  it('leaves the shop whole, and by less than one rounding unit', () => {
    const result = buildCustomerFeeExample(inputs());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // F10: the line is the smallest one that leaves the shop with at least the goods amount.
    expect(result.shopKeepsMinor).toBeGreaterThanOrEqual(result.goodsMinor);
    expect(result.shopKeepsMinor - result.goodsMinor).toBeLessThan(COUNTRY.rounding_unit_minor);
    expect(result.customerFeeMinor % COUNTRY.rounding_unit_minor).toBe(0);
  });

  it('charges Waaiio\u2019s own fee on the goods only, never on the grossed-up total', () => {
    // F11. At the invented 4% rate, a fee charged on the charged total would be 21,636, not 20,000.
    const result = buildCustomerFeeExample(inputs());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const onTheTotal = Math.round(result.totalMinor * 0.04);
    expect(result.platformFeeMinor).toBeLessThan(onTheTotal);
    expect(result.platformFeeMinor).toBe(Math.round(result.goodsMinor * 0.04));
  });

  it('follows the shop\u2019s own agreed rate when it has one', () => {
    // F53: a per-shop rate wins over the plan rate, so the example a shop sees is its own.
    const result = buildCustomerFeeExample(inputs({ customFeePercentage: 1 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.platformFeeMinor).toBe(5_000);
    // A smaller Waaiio fee means a smaller line for the customer.
    const standard = buildCustomerFeeExample(inputs());
    expect(standard.ok && result.customerFeeMinor < standard.customerFeeMinor).toBe(true);
  });

  it('never throws when the plan rate cannot be resolved, and shows nothing', () => {
    // calculateFee throws on a snapshot with no rate for the tier. The guarantee that a shop is
    // never shown a guessed figure evaporates one function out unless the call site catches, so
    // this pins that it does (F53, F14).
    const result = buildCustomerFeeExample(inputs({ snapshot: {} }));
    expect(result).toEqual({ ok: false, code: 'calculator_error' });
  });

  it('refuses a currency whose minor unit is unknown rather than assuming a hundredth', () => {
    const result = buildCustomerFeeExample(inputs({ currency: 'ZZZ' }));
    expect(result).toEqual({ ok: false, code: 'setting_invalid' });
  });

  it('passes the country\u2019s own price through unchanged', () => {
    expect(gatewayPriceFromCountry(COUNTRY)).toEqual({
      percentage: 2,
      flatMinor: 10_000,
      flatWaivedBelowMinor: 250_000,
      capMinor: 200_000,
    });
  });

  it('uses the country\u2019s own rounding unit, never another country\u2019s', () => {
    // S11: a later country must not inherit the first one's rounding. With a rounding unit of one
    // minor unit the line is smaller, and still the smallest that leaves the shop whole.
    const fine = buildCustomerFeeExample(inputs({
      entry: { ...COUNTRY, rounding_unit_minor: 1 },
    }));
    const coarse = buildCustomerFeeExample(inputs());
    expect(fine.ok && coarse.ok).toBe(true);
    if (!fine.ok || !coarse.ok) return;
    expect(fine.customerFeeMinor).toBeLessThan(coarse.customerFeeMinor);
    expect(fine.shopKeepsMinor).toBeGreaterThanOrEqual(fine.goodsMinor);
  });
});
