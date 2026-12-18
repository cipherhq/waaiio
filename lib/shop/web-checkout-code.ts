import { createHmac, randomInt } from 'crypto';

/** Code life (WS-I4): 5 minutes, as phone_otp_challenges. */
export const WEB_CODE_TTL_MS = 5 * 60 * 1000;

function otpSecret(): string {
  const dedicated = process.env.PHONE_OTP_HMAC_SECRET;
  if (process.env.NODE_ENV === 'production') {
    if (!dedicated) throw new Error('PHONE_OTP_HMAC_SECRET is required in production');
    return dedicated;
  }
  return dedicated || process.env.SUPABASE_SERVICE_ROLE_KEY || 'dev-otp-secret';
}

/** HMAC of a code bound to who it was sent to, so a code for one phone/email never matches another. */
export function webCodeHash(kind: 'phone' | 'email', target: string, code: string): string {
  return createHmac('sha256', otpSecret()).update(`web-checkout:${kind}:${target}:${code}`).digest('hex');
}

/** Recovery codes are valid only for the original order and merchant, never for checkout. */
export function webRecoveryCodeHash(businessId: string, orderId: string, phone: string, code: string): string {
  return createHmac('sha256', otpSecret()).update(`web-bank-recovery:${businessId}:${orderId}:${phone}:${code}`).digest('hex');
}

/** Stable secret-keyed sender scope for private proof admission limits. */
export function webBankSenderHash(phone: string): string {
  return createHmac('sha256', otpSecret()).update(`web-bank-sender:${phone}`).digest('hex');
}

export function newWebCode(): string {
  return String(randomInt(100000, 1000000));
}

export function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s()-]/g, '');
  const e164 = digits.startsWith('+') ? digits : `+${digits}`;
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
}

export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (!email) return null;
  return email.length <= 255 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}
