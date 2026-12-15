/**
 * The AI receipt-check line in the shop's "transfer proof received" notification
 * (Owner wording 2026-12-15, SEC-006). It is a hint only: a person still checks
 * the bank and confirms every transfer.
 */
export function aiReceiptCheckLine(matched: boolean): string {
  return matched
    ? 'AI check: amount and reference match. Check your bank app before you confirm.'
    : "AI check: couldn't match";
}
