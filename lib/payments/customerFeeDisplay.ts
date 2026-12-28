/**
 * What the customer reads before paying when a payment carries the payment fee passed on to them
 * (requirements F15, F17, F28, S7 of #1598@r6; English wording §2.9, approved by the Owner).
 *
 * Nothing here works out money. The three amounts come from the payment start that set them
 * (`initializePayment`'s `customerFee`, the pay-link preview, the web shop quote), which in turn
 * come from `resolveCustomerFeeForPayment`, the one resolver every charge uses. This module only
 * words them, so every surface says the same thing in the same order.
 *
 * The block (Owner, 2026-12-28): "Price" (the sale), "Fees", "Total to pay" and a short note, in that
 * order. It REPLACES the message's own line for the sale ("Amount", "Balance", "Total" …), so the
 * customer sees the sale once and one total (Owner's option A). Where a message offers online payment
 * and bank transfer side by side, the sale line becomes "Price" and the fees, the total to pay and the
 * note sit under the online option only, because a bank transfer never carries the fees.
 *
 * With no line, every function here returns its input unchanged or nothing, and the message or page
 * is exactly what it was before this feature existed.
 */

import { fillFlowCopy, getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { CUSTOMER_FEE_LABELS_EN } from '@/lib/payments/customerFeeLabels';

export { CUSTOMER_FEE_LABELS_EN };

/** The three amounts, in MAJOR units of the payment's currency. */
export interface CustomerFeeAmounts {
  goods: number;
  fee: number;
  total: number;
}

/** True only for a real line: a positive fee, with a total that is goods plus the fee to the cent. */
export function hasCustomerFeeLine(amounts: CustomerFeeAmounts | null | undefined): amounts is CustomerFeeAmounts {
  if (!amounts) return false;
  const { goods, fee, total } = amounts;
  if (![goods, fee, total].every(Number.isFinite)) return false;
  if (!(fee > 0) || !(goods > 0)) return false;
  return Math.round(goods * 100) + Math.round(fee * 100) === Math.round(total * 100);
}

/**
 * The block in the customer's language: price, fees, total to pay (bold, as totals are in chat),
 * then the short note. Empty when there is no line.
 *
 * `format` turns a major-unit amount into the shop's currency the way the surrounding message
 * already does (`formatCurrency(amount, countryCode)`), so the figures match the rest of it.
 */
export function customerFeeMessageLines(
  lang: string | undefined,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): string[] {
  if (!hasCustomerFeeLine(amounts)) return [];
  return [
    `${getFlowCopy(lang, 'customer_fee.lbl_price')} ${format(amounts.goods)}`,
    `${getFlowCopy(lang, 'customer_fee.lbl_fee')} ${format(amounts.fee)}`,
    `*${getFlowCopy(lang, 'customer_fee.lbl_total')} ${format(amounts.total)}*`,
    getFlowCopy(lang, 'customer_fee.note'),
  ];
}

/** The last line of `lines` that states the sale amount as formatted, or -1. A summary lists its
 * items before its total, and one item can cost the same as the whole sale, so the last match is it. */
function saleLineIndex(lines: string[], goodsText: string): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(goodsText)) return i;
  }
  return -1;
}

/**
 * A finished chat message with its sale line replaced by the block. If no line carries the sale's
 * formatted amount, the block goes at the end, still in the same message as the pay link (F15).
 * With no line the text is returned unchanged, to the byte.
 */
export function withCustomerFeeLines(
  text: string,
  lang: string | undefined,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): string {
  const block = customerFeeMessageLines(lang, amounts, format);
  if (block.length === 0) return text;
  const lines = text.split('\n');
  const at = saleLineIndex(lines, format(amounts!.goods));
  if (at === -1) return [...lines, '', ...block].join('\n');
  lines.splice(at, 1, ...block);
  return lines.join('\n');
}

/** For a message built as a list: its own sale line, or the block in its place (F15). */
export function customerFeeLinesInstead(
  saleLine: string,
  lang: string | undefined,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): string[] {
  const block = customerFeeMessageLines(lang, amounts, format);
  return block.length === 0 ? [saleLine] : block;
}

/**
 * For a message offering online payment and bank transfer: its own sale line, or "Price" in its
 * place. The fees and the total to pay then go under the online option (`customerFeeOnlineLines`).
 */
export function customerFeePriceInstead(
  saleLine: string,
  lang: string | undefined,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): string {
  if (!hasCustomerFeeLine(amounts)) return saleLine;
  return `${getFlowCopy(lang, 'customer_fee.lbl_price')} ${format(amounts.goods)}`;
}

/** The same as `customerFeePriceInstead`, on a finished message: its last sale line becomes "Price". */
export function withCustomerFeePrice(
  text: string,
  lang: string | undefined,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): string {
  if (!hasCustomerFeeLine(amounts)) return text;
  const lines = text.split('\n');
  const at = saleLineIndex(lines, format(amounts.goods));
  if (at === -1) return text;
  lines[at] = customerFeePriceInstead(lines[at], lang, amounts, format);
  return lines.join('\n');
}

/** Under the online option of a two-option message: fees, total to pay, note. Empty with no line. */
export function customerFeeOnlineLines(
  lang: string | undefined,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): string[] {
  return customerFeeMessageLines(lang, amounts, format).slice(1);
}

/** "Your total has changed. New total: …. Do you want to continue?" (F17), in the customer's language. */
export function customerFeeTotalChangedText(lang: string | undefined, formattedTotal: string): string {
  return fillFlowCopy(lang, 'customer_fee.total_changed', { total: formattedTotal });
}

/**
 * For an email's detail rows: its own sale row, or the price, fees and total rows in its place.
 * English: the emails and web pages that carry a total are English-only today. The note goes in the
 * email's `note`, when `hasCustomerFeeLine` is true.
 */
export function customerFeeDetailRowsInstead(
  saleLabel: string,
  saleValue: string,
  amounts: CustomerFeeAmounts | null | undefined,
  format: (amount: number) => string,
): Record<string, string> {
  if (!hasCustomerFeeLine(amounts)) return { [saleLabel]: saleValue };
  return {
    [CUSTOMER_FEE_LABELS_EN.price]: format(amounts.goods),
    [CUSTOMER_FEE_LABELS_EN.fee]: format(amounts.fee),
    [CUSTOMER_FEE_LABELS_EN.total]: format(amounts.total),
  };
}
