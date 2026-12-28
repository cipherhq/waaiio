/**
 * When the public pages start saying that shops may pass the payment fee to customers (fee
 * pass-on F40, S9). Server only.
 *
 * One date, `CUSTOMER_FEE_PUBLIC_FROM` (`YYYY-MM-DD`, UTC), set by staff. Unset, malformed or still
 * in the future: every page reads exactly as today. From that date the help, terms, refund policy
 * and llms.txt carry the words, and the terms and refund policy show that date as "Last updated".
 * It must be at least 30 days before the first country opens (F57, S28). The shop notice (S31)
 * refuses to send before it, because its email says the terms have been updated.
 */
import { customerFeeDateMs, customerFeeTodayUtc } from '@/shared/customer-fee-config';

/** The date the public words went live, or null while they are off. */
export function customerFeePublicFrom(today: string = customerFeeTodayUtc()): string | null {
  const raw = process.env.CUSTOMER_FEE_PUBLIC_FROM?.trim() ?? '';
  const from = customerFeeDateMs(raw);
  const now = customerFeeDateMs(today);
  if (from === null || now === null || from > now) return null;
  return raw;
}
