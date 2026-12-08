import { createHash } from 'crypto';

/** The payment id of one donation attempt: the same for the same business, campaign and attempt key. */
export function campaignAttemptPaymentId(businessId: string, campaignId: string, attemptKey: string): string {
  return createHash('sha256').update(JSON.stringify([businessId, campaignId, attemptKey]))
    .digest('hex').slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

// Crockford base 32: no I, L, O or U, so a donor reading the code aloud cannot mix up characters.
const SHORT_REF_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Short donor-facing reference for one donation attempt (DON- plus 8 characters, 40 bits of the attempt id). */
export function campaignAttemptShortReference(attemptPaymentId: string): string {
  let value = BigInt(`0x${attemptPaymentId.replace(/-/g, '').slice(0, 10)}`);
  let code = '';
  for (let i = 0; i < 8; i++) {
    code = SHORT_REF_ALPHABET[Number(value % BigInt(32))] + code;
    value /= BigInt(32);
  }
  return `DON-${code}`;
}
