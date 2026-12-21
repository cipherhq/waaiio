/**
 * Paystack "Pay with Transfer" (`bank_transfer` channel) is always offered.
 * Owner decision 2026-12-09 ("No, always on"): a shop cannot switch it off.
 *
 * No list (null/empty) means "all channels", which already includes transfer.
 * A list is always sent with `bank_transfer` in it.
 */
export const ALWAYS_ON_PAYSTACK_CHANNEL = 'bank_transfer';

// Paystack's documented transaction channels. Unknown/missing observations are
// not evidence of a card payment and must never populate reporting metadata.
const PAYSTACK_CHANNELS = new Set(['card', 'bank', 'apple_pay', 'ussd', 'qr', 'mobile_money', 'bank_transfer', 'eft', 'capitec_pay', 'payattitude']);

export function normalizePaystackChannel(channel: unknown): string | undefined {
  return typeof channel === 'string' && PAYSTACK_CHANNELS.has(channel) ? channel : undefined;
}

export function withAlwaysOnPaystackChannels(channels: readonly string[] | null | undefined): string[] | undefined {
  if (!channels || channels.length === 0) return undefined;
  return channels.includes(ALWAYS_ON_PAYSTACK_CHANNEL)
    ? [...channels]
    : [...channels, ALWAYS_ON_PAYSTACK_CHANNEL];
}

/** A shop's stored `businesses.payment_channels`, as a list or undefined (= all). */
export function storedPaymentChannels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((c): c is string => typeof c === 'string' && c.length > 0);
  return list.length > 0 ? list : undefined;
}
