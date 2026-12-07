/**
 * Refund fix PR 6b: the refund window's fee sentences from the preview figures
 * (approved words W1, W2, W3, N2; Owner answers Q1 = A, Q4 = B, 2026-12-03).
 */
import { describe, expect, it } from 'vitest';
import { refundPreviewSentences, type RefundPreview } from '@/lib/payments/refund-preview-words';

const money = (x: number) => `NGN ${x.toLocaleString('en')}`;
const held = (p: Partial<RefundPreview>): RefundPreview => ({ held: true, currency: 'NGN', full: true, partly_refunded_before: false,
  provider_fee: 1600, fee_recorded: true, waived: false, waaiio_fee_returned: 3000, ...p });

describe('refund window fee sentences', () => {
  it('W1: a full refund with the provider fee recorded', () => {
    expect(refundPreviewSentences(held({}), money)).toEqual([
      'Your payment provider does not return its fee. NGN 1,600 will come out of your next payout.',
      "Waaiio's fee of NGN 3,000 is returned to you.",
    ]);
  });

  it('N2: the last part of a sale partly refunded before', () => {
    expect(refundPreviewSentences(held({ partly_refunded_before: true, waaiio_fee_returned: 1800 }), money)).toEqual([
      'Your payment provider does not return its fee. NGN 1,600 will come out of your next payout.',
      "Waaiio's remaining fee of NGN 1,800 is returned to you.",
    ]);
  });

  it('Q4 = B: a full refund with no provider fee recorded: W3, then Waaiio\'s fee returned', () => {
    expect(refundPreviewSentences(held({ fee_recorded: false, provider_fee: 0 }), money)).toEqual([
      'Your payment provider may not return its fee.',
      "Waaiio's fee of NGN 3,000 is returned to you.",
    ]);
  });

  it('W2: a part refund', () => {
    expect(refundPreviewSentences(held({ full: false }), money)).toEqual([
      "Waaiio's fee goes down in proportion. Your payment provider's fee is not returned.",
    ]);
  });

  it('a waived Waaiio fee: no fee-returned sentence (F9); Q1 = A: a part refund shows only W2\'s second sentence', () => {
    expect(refundPreviewSentences(held({ waived: true, waaiio_fee_returned: 0 }), money)).toEqual([
      'Your payment provider does not return its fee. NGN 1,600 will come out of your next payout.',
    ]);
    expect(refundPreviewSentences(held({ waived: true, partly_refunded_before: true, waaiio_fee_returned: 0 }), money)).toEqual([
      'Your payment provider does not return its fee. NGN 1,600 will come out of your next payout.',
    ]);
    expect(refundPreviewSentences(held({ waived: true, fee_recorded: false, provider_fee: 0, waaiio_fee_returned: 0 }), money)).toEqual([
      'Your payment provider may not return its fee.',
    ]);
    expect(refundPreviewSentences(held({ waived: true, full: false }), money)).toEqual(["Your payment provider's fee is not returned."]);
  });

  it('nothing for a sale Waaiio does not hold (connected, own keys, split), or with no preview', () => {
    expect(refundPreviewSentences({ held: false, currency: 'NGN' }, money)).toEqual([]);
    expect(refundPreviewSentences(null, money)).toEqual([]);
  });
});
