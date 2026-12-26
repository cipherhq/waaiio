/**
 * M703 — the TypeScript mirror of the per-country pass-on fee settings (F6, F54, S11, S13, S23).
 *
 * The database is the authority: `lib/__tests__/customer-fee-settings-db.test.ts` proves the SQL
 * validators, the resolvers and the open-only-on-an-allowed-reading gate against the real migration
 * chain. This file proves the TypeScript readers agree with that behaviour, so a server reader and a
 * database save never disagree about whether a country is open.
 *
 * Synthetic figures only: the gateway price, the country codes and the reading are invented here.
 */
import { describe, it, expect } from 'vitest';
import {
  CUSTOMER_FEE_ROUTES,
  customerFeeConfigProblem,
  customerFeeCountryProblem,
  customerFeeReadingProblem,
  customerFeeReviewDue,
  isCustomerFeeOpen,
  mayMentionFreeBankTransfer,
  resolveCustomerFeeCountry,
  type CustomerFeeConfigSnapshot,
  type CustomerFeeCountry,
  type CustomerFeeReading,
} from '../customerFeeSettings';

const reading = (patch: Partial<CustomerFeeReading> = {}): CustomerFeeReading => ({
  verdict: 'allowed',
  date_read: '2026-01-01',
  sources: ['https://example.invalid/rules'],
  reason: 'Synthetic reading for tests.',
  written_by: 'Test Writer',
  owner_signed_by: 'Test Owner',
  owner_signed_at: '2026-01-02',
  review_by: '2026-12-01',
  document: 'test-reading.md',
  bank_transfer_sentence_allowed: false,
  ...patch,
});

const country = (patch: Partial<CustomerFeeCountry> = {}): CustomerFeeCountry => ({
  open: true,
  price: { percentage: 2, flat_minor: 5000, flat_waived_below_minor: 100000, cap_minor: 80000 },
  rounding_unit_minor: 100,
  example_sale_minor: 100000,
  routes: { platform: true, platform_split: false, byo: false },
  reading: reading(),
  ...patch,
});

const snapshot = (entry: CustomerFeeCountry | null, stop?: boolean): CustomerFeeConfigSnapshot => {
  const by_country: Record<string, CustomerFeeCountry> = entry ? { ZZ: entry } : {};
  return { customer_fee: { ...(stop === undefined ? {} : { stop }), by_country } };
};

describe('M703 customer fee settings (TypeScript mirror of the SQL)', () => {
  describe('resolveCustomerFeeCountry', () => {
    it('returns null for an absent snapshot, key or country', () => {
      expect(resolveCustomerFeeCountry(null, 'ZZ')).toBeNull();
      expect(resolveCustomerFeeCountry({}, 'ZZ')).toBeNull();
      expect(resolveCustomerFeeCountry(snapshot(country()), 'YY')).toBeNull();
      expect(resolveCustomerFeeCountry(snapshot(country()), null)).toBeNull();
    });
    it('returns the recorded country', () => {
      expect(resolveCustomerFeeCountry(snapshot(country()), 'ZZ')?.open).toBe(true);
    });
  });

  describe('isCustomerFeeOpen', () => {
    it('is false for everything unrecorded', () => {
      expect(isCustomerFeeOpen(null, 'ZZ', 'platform')).toBe(false);
      expect(isCustomerFeeOpen({}, 'ZZ', 'platform')).toBe(false);
      expect(isCustomerFeeOpen(snapshot(null), 'ZZ', 'platform')).toBe(false);
    });
    it('is true only for an open country, an allowed reading and an open route', () => {
      expect(isCustomerFeeOpen(snapshot(country()), 'ZZ', 'platform')).toBe(true);
      expect(isCustomerFeeOpen(snapshot(country({ open: false })), 'ZZ', 'platform')).toBe(false);
      expect(isCustomerFeeOpen(snapshot(country()), 'ZZ', 'byo')).toBe(false);
      expect(isCustomerFeeOpen(snapshot(country()), 'ZZ', 'platform_split')).toBe(false);
    });
    it('is false when the verdict is not allowed, even if the row says open', () => {
      for (const verdict of ['not_allowed', 'unclear'] as const) {
        expect(isCustomerFeeOpen(snapshot(country({ reading: reading({ verdict }) })), 'ZZ', 'platform')).toBe(false);
      }
    });
    it('is false for a route the settings do not mention at all', () => {
      const entry = country({ routes: { platform: true } });
      expect(isCustomerFeeOpen(snapshot(entry), 'ZZ', 'byo')).toBe(false);
    });
    it('the emergency stop closes every country and every route at once', () => {
      for (const route of CUSTOMER_FEE_ROUTES) {
        expect(isCustomerFeeOpen(snapshot(country({ routes: { platform: true, platform_split: true, byo: true } }), true), 'ZZ', route)).toBe(false);
      }
      expect(isCustomerFeeOpen(snapshot(country(), false), 'ZZ', 'platform')).toBe(true);
    });
  });

  describe('a passed review date never closes a country (F54)', () => {
    it('stays open after the review date, and only reports that a review is due', () => {
      const snap = snapshot(country());
      expect(isCustomerFeeOpen(snap, 'ZZ', 'platform')).toBe(true);
      expect(customerFeeReviewDue(country(), '2027-12-01')).toBe(true);
      expect(customerFeeReviewDue(country(), '2026-06-01')).toBe(false);
      expect(customerFeeReviewDue(null, '2027-12-01')).toBe(false);
    });
  });

  describe('mayMentionFreeBankTransfer', () => {
    it('is false unless the country is open on a route and the reading allows the sentence', () => {
      expect(mayMentionFreeBankTransfer(snapshot(country()), 'ZZ')).toBe(false);
      const allowed = country({ reading: reading({ bank_transfer_sentence_allowed: true }) });
      expect(mayMentionFreeBankTransfer(snapshot(allowed), 'ZZ')).toBe(true);
      expect(mayMentionFreeBankTransfer(snapshot({ ...allowed, open: false }), 'ZZ')).toBe(false);
      expect(mayMentionFreeBankTransfer(snapshot(allowed, true), 'ZZ')).toBe(false);
      expect(mayMentionFreeBankTransfer(null, 'ZZ')).toBe(false);
    });
  });

  describe('validators agree with the SQL', () => {
    it('a complete reading passes; any missing or blank field fails', () => {
      expect(customerFeeReadingProblem(reading())).toBeNull();
      for (const key of ['reason', 'written_by', 'owner_signed_by', 'document'] as const) {
        expect(customerFeeReadingProblem(reading({ [key]: '  ' }))).toContain(key);
      }
      expect(customerFeeReadingProblem(reading({ sources: [] }))).toContain('at least one');
      expect(customerFeeReadingProblem(reading({ verdict: 'probably' as never }))).toContain('verdict');
      expect(customerFeeReadingProblem(null)).toBeTruthy();
    });
    it('a stale or inverted review date fails', () => {
      expect(customerFeeReadingProblem(reading({ review_by: '2025-12-01' }))).toContain('after date_read');
      expect(customerFeeReadingProblem(reading({ review_by: '2027-06-01' }))).toContain('12 months');
    });
    it('THE GATE: open is refused unless the verdict is allowed', () => {
      expect(customerFeeCountryProblem(country())).toBeNull();
      expect(customerFeeCountryProblem(country({ reading: reading({ verdict: 'unclear' }) })))
        .toContain('allowed');
      expect(customerFeeCountryProblem(country({ open: false, reading: reading({ verdict: 'unclear' }) }))).toBeNull();
    });
    it('a gateway percentage above the sanity ceiling is refused', () => {
      for (const percentage of [20.001, 88, 100]) {
        expect(customerFeeCountryProblem(country({
          price: { percentage, flat_minor: 0, flat_waived_below_minor: 0, cap_minor: null },
        }))).toContain('between 0 and 20');
      }
      expect(customerFeeCountryProblem(country({
        price: { percentage: 20, flat_minor: 0, flat_waived_below_minor: 0, cap_minor: null },
      }))).toBeNull();
    });
    it('the whole value: empty passes, an unknown key and a bad country code fail', () => {
      expect(customerFeeConfigProblem({})).toBeNull();
      expect(customerFeeConfigProblem(snapshot(country()).customer_fee)).toBeNull();
      expect(customerFeeConfigProblem({ nope: 1 })).toContain('unknown key');
      expect(customerFeeConfigProblem({ by_country: { Zedland: country() } })).toContain('country');
    });
  });
});
