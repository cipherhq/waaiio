import { describe, expect, it } from 'vitest';
import { PAID_BY_COLUMN_TITLE, paidByLabel } from '@/shared/donation-paid-by';

// payment_method rides on real payment rows but is deliberately ignored (see shared/donation-paid-by);
// routing literals through this typed wrapper documents that while satisfying excess-property checks.
const pay = (p: { payment_method?: string | null; gateway?: string | null }) => paidByLabel(p);

// Owner 2026-12-06, option A: "Bank transfer" / "Online payment", column "Paid by", "—" without a payment.
describe('paidByLabel', () => {
  it('uses the Owner-approved words', () => {
    expect(PAID_BY_COLUMN_TITLE).toBe('Paid by');
    expect(pay({ payment_method: 'bank_transfer', gateway: 'direct' })).toBe('Bank transfer');
    expect(pay({ payment_method: null, gateway: 'direct' })).toBe('Bank transfer');
    for (const gateway of ['paystack', 'stripe', 'flutterwave', 'square', 'paypal']) {
      expect(pay({ payment_method: null, gateway })).toBe('Online payment');
    }
    expect(pay({ payment_method: 'card', gateway: 'paystack' })).toBe('Online payment');
  });

  it('an online payment whose provider channel was bank transfer is still "Online payment"', () => {
    // Paystack and Flutterwave store the customer's channel in payment_method.
    expect(pay({ payment_method: 'bank_transfer', gateway: 'paystack' })).toBe('Online payment');
    expect(pay({ payment_method: 'bank_transfer', gateway: 'flutterwave' })).toBe('Online payment');
    expect(pay({ payment_method: 'bank_transfer', gateway: null })).toBe('—');
  });

  it('shows "—" when there is no linked payment or nothing recorded', () => {
    expect(paidByLabel(null)).toBe('—');
    expect(paidByLabel(undefined)).toBe('—');
    expect(pay({ payment_method: null, gateway: null })).toBe('—');
  });
});
