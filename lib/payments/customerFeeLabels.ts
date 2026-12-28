/**
 * English labels for the payment fee lines on web pages and in emails (wording §2.9 of #1598@r6,
 * approved by the Owner; "Price" and "Fees" are the Owner's of 2026-12-28, as is leaving out the
 * note). The block opens with the sale as "Price", then the fees and the total to pay.
 *
 * A module of its own, with no imports, so a browser page can show the lines without pulling in the
 * bot's copy tables. The bot copy (`customer_fee.*` in flow-localization) says the same in English,
 * and a test holds the two together.
 */
export const CUSTOMER_FEE_LABELS_EN = {
  price: 'Price',
  fee: 'Fees',
  total: 'Total to pay',
} as const;

/** "Your total has changed. New total: …. Do you want to continue?" (F17), English. */
export function customerFeeTotalChangedEn(formattedTotal: string): string {
  return `Your total has changed. New total: ${formattedTotal}. Do you want to continue?`;
}

/**
 * The decline message when a saved-card charge would take a different total from the one the
 * customer was shown (F17): nothing is created or charged.
 */
export const CUSTOMER_FEE_TOTAL_CHANGED = 'customer_fee_total_changed';
