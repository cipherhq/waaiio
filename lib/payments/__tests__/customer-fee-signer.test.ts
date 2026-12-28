/**
 * The signer rule for country readings (Owner decision 2026-12-25), and the two places where the
 * TypeScript mirror of the M703 validator used to be looser than the SQL.
 *
 * Synthetic values only: the country code, the price and the reading are invented for this test.
 */
import { describe, it, expect } from 'vitest';
import {
  CUSTOMER_FEE_MAX_GATEWAY_PERCENTAGE,
  customerFeeConfigProblem,
  customerFeeCountryProblem,
  customerFeeDateMs,
  customerFeeReadingProblem,
  customerFeeSignatureProblem,
  customerFeeTodayUtc,
  type CustomerFeeConfig,
  type CustomerFeeCountry,
  type CustomerFeeReading,
} from '@/shared/customer-fee-config';
import { MAX_GATEWAY_PERCENTAGE } from '@/lib/payments/customerFee';
import * as serverModule from '@/lib/payments/customerFeeSettings';

const TODAY = '2026-06-15';
const ME = 'signer@example.test';

const reading = (patch: Partial<CustomerFeeReading> = {}): CustomerFeeReading => ({
  verdict: 'allowed',
  date_read: '2026-06-01',
  sources: ['https://example.invalid/rules'],
  reason: 'Synthetic reading for tests.',
  written_by: 'Test Writer',
  owner_signed_by: ME,
  owner_signed_at: TODAY,
  review_by: '2027-05-01',
  document: 'test-reading.md',
  bank_transfer_sentence_allowed: false,
  ...patch,
});

const country = (patch: Partial<CustomerFeeCountry> = {}): CustomerFeeCountry => ({
  open: false,
  price: { percentage: 2, flat_minor: 5000, flat_waived_below_minor: 100000, cap_minor: 80000 },
  rounding_unit_minor: 100,
  example_sale_minor: 100000,
  routes: { platform: false, platform_split: false, byo: false },
  reading: reading(),
  ...patch,
});

const config = (entry: CustomerFeeCountry, stop?: boolean): CustomerFeeConfig => ({
  ...(stop === undefined ? {} : { stop }),
  by_country: { ZZ: entry },
});

describe('the signer rule: a new or changed reading must name the admin saving it, signed today', () => {
  it('accepts a new reading that names the saving admin and today', () => {
    expect(customerFeeSignatureProblem(undefined, config(country()), ME, TODAY)).toBeNull();
    expect(customerFeeSignatureProblem({}, config(country()), ME, TODAY)).toBeNull();
  });

  it('compares the address without case or surrounding spaces', () => {
    const entry = country({ reading: reading({ owner_signed_by: '  Signer@Example.TEST ' }) });
    expect(customerFeeSignatureProblem(undefined, config(entry), 'SIGNER@example.test', TODAY)).toBeNull();
  });

  it('REFUSES a new reading that names someone else as the signer', () => {
    const entry = country({ reading: reading({ owner_signed_by: 'owner@example.test' }) });
    const problem = customerFeeSignatureProblem(undefined, config(entry), ME, TODAY);
    expect(problem).toContain('by_country[ZZ]');
    expect(problem).toContain('must name you');
  });

  it('REFUSES a new reading dated any day but today', () => {
    for (const day of ['2026-06-14', '2026-06-16', '2025-06-15']) {
      const entry = country({ reading: reading({ owner_signed_at: day }) });
      expect(customerFeeSignatureProblem(undefined, config(entry), ME, TODAY)).toContain('signed today');
    }
  });

  it('REFUSES a changed reading that keeps the old signature (an edit is a new signature)', () => {
    const saved = config(country({ reading: reading({ owner_signed_by: 'owner@example.test', owner_signed_at: '2026-01-02' }) }));
    const edited = config(country({ reading: reading({ owner_signed_by: 'owner@example.test', owner_signed_at: '2026-01-02', reason: 'Changed.' }) }));
    expect(customerFeeSignatureProblem(saved, edited, ME, TODAY)).toContain('must name you');
  });

  it('REFUSES copying a reading signed by someone else onto a country that had none', () => {
    const signedElsewhere = reading({ owner_signed_by: 'owner@example.test', owner_signed_at: '2026-01-02' });
    const saved: CustomerFeeConfig = { by_country: { YY: country({ reading: signedElsewhere }) } };
    const next: CustomerFeeConfig = { by_country: { YY: country({ reading: signedElsewhere }), ZZ: country({ reading: signedElsewhere }) } };
    expect(customerFeeSignatureProblem(saved, next, ME, TODAY)).toContain('by_country[ZZ]');
  });

  it('an UNCHANGED reading keeps its signature, so another admin can change prices, routes or close it', () => {
    const signed = reading({ owner_signed_by: 'owner@example.test', owner_signed_at: '2026-01-02' });
    const saved = config(country({ open: true, routes: { platform: true }, reading: signed }));
    // The same reading with its keys in another order is still the same reading.
    const reordered = JSON.parse(JSON.stringify(signed, Object.keys(signed).reverse())) as CustomerFeeReading;
    const closed = config(country({ open: false, routes: { platform: false }, reading: reordered }));
    expect(customerFeeSignatureProblem(saved, closed, ME, TODAY)).toBeNull();
    const repriced = config(country({ open: true, routes: { platform: true }, price: { percentage: 1.5, flat_minor: 0, flat_waived_below_minor: 0, cap_minor: null }, reading: signed }));
    expect(customerFeeSignatureProblem(saved, repriced, ME, TODAY)).toBeNull();
  });

  it('the emergency stop and removing a country never need a signature', () => {
    const signed = reading({ owner_signed_by: 'owner@example.test', owner_signed_at: '2026-01-02' });
    const saved = config(country({ reading: signed }));
    expect(customerFeeSignatureProblem(saved, config(country({ reading: signed }), true), ME, TODAY)).toBeNull();
    expect(customerFeeSignatureProblem(saved, { by_country: {} }, ME, TODAY)).toBeNull();
    expect(customerFeeSignatureProblem(saved, { stop: true }, ME, TODAY)).toBeNull();
  });

  it('an admin account with no email address cannot sign anything', () => {
    expect(customerFeeSignatureProblem(undefined, config(country()), '', TODAY)).toContain('email');
  });

  it('today is the UTC date', () => {
    expect(customerFeeTodayUtc(new Date('2026-06-15T23:30:00-05:00'))).toBe('2026-06-16');
    expect(customerFeeTodayUtc(new Date('2026-06-15T00:30:00+01:00'))).toBe('2026-06-14');
  });
});

describe('the mirror is no looser than the SQL (follow-ups from review of #1580)', () => {
  it('refuses unknown keys in a reading, a country and a price, as the SQL does', () => {
    expect(customerFeeReadingProblem({ ...reading(), signed_by_uid: 'x' })).toContain('unknown key "signed_by_uid"');
    expect(customerFeeCountryProblem({ ...country(), note: 'x' })).toContain('unknown key "note"');
    expect(customerFeeCountryProblem(country({ price: { ...country().price, vat: 1 } as never }))).toContain('price: unknown key "vat"');
  });

  it('refuses a percentage with more than three decimal places', () => {
    expect(customerFeeCountryProblem(country({ price: { ...country().price, percentage: 1.2345 } }))).toContain('three decimal');
    expect(customerFeeCountryProblem(country({ price: { ...country().price, percentage: 1.234 } }))).toBeNull();
  });

  it('refuses a rolled-over calendar date such as 30 February', () => {
    expect(customerFeeDateMs('2026-02-30')).toBeNull();
    expect(customerFeeDateMs('2026-02-28')).not.toBeNull();
    expect(customerFeeReadingProblem(reading({ date_read: '2026-02-30' }))).toContain('date_read');
    expect(customerFeeReadingProblem(reading({ owner_signed_at: '2026-13-01' }))).toContain('owner_signed_at');
  });

  it('refuses an array where an object is required', () => {
    expect(customerFeeCountryProblem(country({ routes: [] as never }))).toContain('routes must be an object');
    expect(customerFeeConfigProblem({ by_country: [] })).toContain('by_country must be an object');
    expect(customerFeeConfigProblem([])).toContain('must be an object');
  });

  it('refuses a price with no cap_minor key at all', () => {
    const { cap_minor: _omit, ...noCap } = country().price;
    expect(customerFeeCountryProblem(country({ price: noCap as never }))).toContain('cap_minor');
  });

  it('the shared ceiling equals the calculator ceiling', () => {
    expect(CUSTOMER_FEE_MAX_GATEWAY_PERCENTAGE).toBe(MAX_GATEWAY_PERCENTAGE);
  });

  it('the server module re-exports the very same checks, so there is one copy', () => {
    expect(serverModule.customerFeeConfigProblem).toBe(customerFeeConfigProblem);
    expect(serverModule.customerFeeSignatureProblem).toBe(customerFeeSignatureProblem);
  });
});
