/**
 * The public words about shops passing the payment fee to customers (fee pass-on F40, S9),
 * approved by the Owner on 2026-12-28 as written (W1–W5). No imports, so client pages can use them.
 *
 * They show only from the switch date (`customerFeePublicFrom`, server; `useCustomerFeePublicFrom`,
 * client). Before it every page reads exactly as today.
 */

/** W1: one sentence added at the end of "Are there any hidden fees?" and "What are the fees?". */
export const CUSTOMER_FEE_HIDDEN_FEES_ADDITION =
  'In some countries you can choose to have your customers pay the payment fee instead. It is off unless you turn it on, and customers see it before they pay.';

/** W2: a new public Help question, for customers. */
export const CUSTOMER_FEE_HELP_QUESTION = 'Why does my total include fees?';
export const CUSTOMER_FEE_HELP_ANSWER =
  'In some countries a shop can choose to add the payment fee to your total. You see the price, the fees and the total to pay before you pay. If the shop refunds you, the fees come back too: all of them for a full refund, the same share for a part refund.';

/** W3: Terms, section 5, a new subsection. */
export const CUSTOMER_FEE_TERMS_HEADING = 'Payment fee paid by customers';
export const CUSTOMER_FEE_TERMS =
  'In countries where we offer it, you may choose to add the payment fee to your customers’ total. It is off unless you turn it on. When it is on, your customers see the fee and the total before they pay. When you refund a customer, you return the same share of the fee as of the sale. Our platform fee and your payment provider’s fees still apply as set out above. If your provider charges more or less than the fee your customer paid, the difference is yours, not Waaiio’s.';

/** W4: Refund policy, section 3, a new paragraph (the heading is shown in bold). */
export const CUSTOMER_FEE_REFUND_HEADING = 'Payment fee paid by customers.';
export const CUSTOMER_FEE_REFUND =
  'In some countries a business can choose to add the payment fee to its customers’ total. When it does, a refund returns that fee to the customer too: all of it on a full refund, the same share on a part refund. The gateway’s own processing fee is still not returned to the business.';

/** W5: llms.txt, a new line in the Pricing list. */
export const CUSTOMER_FEE_LLMS_LINE =
  '- **Payment fee paid by customers** (some countries only): a shop can choose to add the payment fee to its customers’ total. Off unless the shop turns it on; customers see it before they pay and get it back on refunds.';

/** "December 26, 2026" style, as the Terms and Refund policy print their "Last updated" date. */
export function customerFeeLastUpdated(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
}

/**
 * The "Last updated" date a page prints: the later of the page's own last change (`pageIso`) and
 * the payment fee switch date (`switchIso`, null while the words are off). Both `YYYY-MM-DD`, so
 * they compare as text.
 */
export function customerFeePageLastUpdated(pageIso: string, switchIso: string | null): string {
  return customerFeeLastUpdated(switchIso && switchIso > pageIso ? switchIso : pageIso);
}
