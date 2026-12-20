import { createHmac, timingSafeEqual } from 'crypto';

const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Verify the signed request body and the freshness of the delivery signature. */
export function verifyStripeSignature(rawBody: string, signature: string, secret: string): boolean {
  if (!secret || !signature) return false;

  const parts = signature.split(',');
  const timestamps = parts.filter(part => part.startsWith('t='));
  const signatures = parts.filter(part => part.startsWith('v1=')).map(part => part.slice(3));
  if (timestamps.length !== 1 || signatures.length === 0) return false;

  const timestamp = timestamps[0].slice(2);
  if (!/^\d+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(seconds) || Math.abs(now - seconds) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return signatures.some(candidate => candidate.length === expected.length &&
    /^[0-9a-f]{64}$/.test(candidate) && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected)));
}
