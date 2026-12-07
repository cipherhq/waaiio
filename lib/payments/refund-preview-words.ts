/**
 * The refund window's fee sentences (refund fix PR 6b; approved words W1, W2,
 * W3, N2, with the Owner's answers of 2026-12-03 to Q1 and Q4), from the
 * database's preview figures (svc_refund_preview, M580). Nothing is shown for
 * a sale Waaiio does not hold (connected, own keys or split: F12).
 *
 * - Full refund, provider fee recorded: W1 (N2 when the sale was partly
 *   refunded before).
 * - Full refund, no provider fee recorded (Q4 = B): W3, then "Waaiio's fee of
 *   {X} is returned to you."
 * - Part refund: W2; when Waaiio's fee was waived (Q1 = A) only its second
 *   sentence.
 * - Waived fee: the sentence about Waaiio's fee returned is left out (r7 F9);
 *   so is a returned amount of 0.
 */
export interface RefundPreview {
  held: boolean;
  currency?: string;
  full?: boolean;
  partly_refunded_before?: boolean;
  provider_fee?: number;
  fee_recorded?: boolean;
  waived?: boolean;
  waaiio_fee_returned?: number;
}

export function refundPreviewSentences(p: RefundPreview | null, money: (amount: number) => string): string[] {
  if (!p || !p.held) return [];
  const returned = Number(p.waaiio_fee_returned ?? 0);
  const feeBack = !p.waived && returned > 0;
  if (!p.full) {
    // W2; Q1 = A: with the fee waived, only its second sentence.
    return p.waived
      ? ["Your payment provider's fee is not returned."]
      : ["Waaiio's fee goes down in proportion. Your payment provider's fee is not returned."];
  }
  if (!p.fee_recorded) {
    // W3; Q4 = B: then Waaiio's fee returned (W1's last sentence).
    return ['Your payment provider may not return its fee.', ...(feeBack ? [`Waaiio's fee of ${money(returned)} is returned to you.`] : [])];
  }
  const provider = `Your payment provider does not return its fee. ${money(Number(p.provider_fee ?? 0))} will come out of your next payout.`;
  if (p.partly_refunded_before) {
    // N2
    return [provider, ...(feeBack ? [`Waaiio's remaining fee of ${money(returned)} is returned to you.`] : [])];
  }
  // W1
  return [provider, ...(feeBack ? [`Waaiio's fee of ${money(returned)} is returned to you.`] : [])];
}
