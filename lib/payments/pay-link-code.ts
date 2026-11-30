/**
 * Short code for a payment id in pay links: the UUID's 128 bits as 22 base-62 characters.
 *
 * Letters and digits only, so messaging apps and email clients have no `-` or `_` to treat
 * as formatting or punctuation. Fixed length and case-sensitive: every UUID has exactly one
 * code, and a string that is not some UUID's code decodes to null.
 */
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const CODE_LENGTH = 22;
const CODE = /^[0-9A-Za-z]{22}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const BASE = BigInt(62);
const LIMIT = BigInt(1) << BigInt(128);

export function encodePaymentId(id: string): string {
  if (!UUID.test(id)) throw new Error('Payment id is not a UUID');
  let value = BigInt(`0x${id.replace(/-/g, '')}`);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code = ALPHABET[Number(value % BASE)] + code;
    value /= BASE;
  }
  return code;
}

/** The payment id a pay link's ref names: a short code, or a UUID as it is. Anything else is null. */
export function paymentIdFromRef(ref: string): string | null {
  if (UUID.test(ref)) return ref;
  if (!CODE.test(ref)) return null;
  let value = BigInt(0);
  for (const char of ref) value = value * BASE + BigInt(ALPHABET.indexOf(char));
  if (value >= LIMIT) return null;
  const hex = value.toString(16).padStart(32, '0');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
