/**
 * Customer checkout wording for Waaiio Delivery (requirements r3.1 §7, W-D1–W-D9, Owner-approved under DECIDED Q16).
 * English only for now: the option is Lagos-only and off by default. Change these strings only with an Owner decision.
 */

/** ₦ amount from kobo: whole naira with thousands separators, kobo only when not whole. */
export function naira(minor: number): string {
  const value = minor / 100;
  const whole = Number.isInteger(value);
  return `₦${value.toLocaleString('en-NG', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** Road distance from tenths of a km: "3.4". */
export function km(tenths: number): string {
  return (tenths / 10).toFixed(1);
}

export const WD_COPY = {
  /** W-D1 choice row: no fee here; the fee is shown on W-D5 after the drop-off is confirmed (Owner 2026-12-09). */
  rowTitle: 'Waaiio Delivery',
  /** W-D2 */
  askDropoff: 'Where should we deliver? Tap 📎 → Location to send a pin, or type your address.',
  /** W-D3 */
  confirmAddress: (formatted: string) => `Is this your address?\n${formatted}`,
  confirmYes: 'Yes',
  confirmPin: 'No, send a pin',
  /** W-D4 */
  needPin: "We couldn't find that address exactly. Please send a location pin so the rider finds you.",
  /** W-D5 */
  quote: (area: string, feeMinor: number, tenths: number) =>
    `Waaiio Delivery to ${area}: ${naira(feeMinor)} (${km(tenths)} km).\n`
    + "You pay for the items and delivery together now. The delivery address can't be changed after you pay.",
  quoteContinue: 'Continue',
  quoteChange: 'Change address',
  /** W-D6 */
  notForAddress: "Waaiio Delivery isn't available for this address. Please choose another option.",
  /** W-D7 */
  notNow: 'Waaiio Delivery is not available right now. Please choose another option.',
  /** W-D8 summary lines; shopCharges is the shop's own lines (promo, discount), possibly empty. */
  summary: (p: { goodsMinor: number; shopCharges: string[]; tenths: number; feeMinor: number; totalMinor: number; shop: string }) =>
    [`Items: ${naira(p.goodsMinor)}`, ...p.shopCharges, `Waaiio Delivery (${km(p.tenths)} km): ${naira(p.feeMinor)}`,
      `Total: ${naira(p.totalMinor)}`, `Your items are sold by ${p.shop}. Delivery is provided by Waaiio.`].join('\n'),
  /** W-D9 */
  priceChanged: (feeMinor: number) => `Your price changed because the quote expired. New delivery price: ${naira(feeMinor)}.`,
  priceContinue: 'Continue',
  priceCancel: 'Cancel',
  /** The approved generic error. */
  error: 'Something went wrong. Please try again.',
  /** W-D30 (refund sent; Owner-approved wording 2026-12-08). Sent as a free reply inside the customer's window. */
  refundSent: (amountMinor: number) => `Your ${naira(amountMinor)} Waaiio Delivery refund has been sent. It can take a few days to show.`,
} as const;
