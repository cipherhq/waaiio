/**
 * Waaiio Delivery PR-6 (M624): Paystack calls for rider payouts, on the separate rider-payout Paystack account
 * (X9 = A, Q19 (b)): PAYSTACK_RIDER_PAYOUT_SECRET_KEY, never PAYSTACK_SECRET_KEY and never a merchant's key.
 * Without the key every call fails closed (nothing is sent). Calls time out after 8 seconds.
 *
 *   balance()           Check Balance (WD-M12 (iv)); null when unknown, and the caller sends nothing.
 *   initiate()          one Transfer for one attempt reference. The answer is classified so that money is never sent
 *                       twice: only a definite refusal (nothing created) is 'rejected'; a timeout, a server error, a
 *                       duplicate-reference answer or anything unclear is 'unknown' and is verified by reference later.
 *   verify()            Verify Transfer by reference: a final status, or null while unknown / not found.
 */

const BASE = 'https://api.paystack.co';

/**
 * The rider-payout key, or null (nothing runs: fail closed). The main account's key must be set; the rider key must
 * be a different key in the same mode (test with test, live with live), so merchant transfer events are never read
 * as rider events and production never pays riders from a test account (nor a test setup from a live one).
 */
const KEY_MODE = /^sk_(test|live)_/;
export function riderPayoutKey(): string | null {
  const k = process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY;
  const main = process.env.PAYSTACK_SECRET_KEY;
  const mode = k ? KEY_MODE.exec(k)?.[1] : undefined;
  if (!k || !mode || !main || k === main) return null;
  if (KEY_MODE.exec(main)?.[1] !== mode) return null;
  return k;
}

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any } | null> {
  const k = riderPayoutKey();
  if (!k) return null;
  try {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

/** The NGN balance of the rider-payout account, in kobo; null when it cannot be read. */
export async function balance(): Promise<number | null> {
  const r = await call('/balance');
  if (!r || r.status !== 200 || !r.body?.status || !Array.isArray(r.body.data)) return null;
  const ngn = r.body.data.find((b: any) => b?.currency === 'NGN');
  const v = Number(ngn?.balance);
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export type InitiateOutcome =
  | { outcome: 'accepted'; transferCode: string | null }
  | { outcome: 'rejected'; reason: string }
  | { outcome: 'unknown'; reason: string; transferCode: string | null }
  | { outcome: 'otp'; reason: string; transferCode: string | null }
  | { outcome: 'not_configured' };

const TRF = /^TRF_[A-Za-z0-9]{4,60}$/;
const code = (v: unknown) => (typeof v === 'string' && TRF.test(v) ? v : null);

export async function initiate(o: { reference: string; amountMinor: number; recipientCode: string; reason: string })
  : Promise<InitiateOutcome> {
  if (!riderPayoutKey()) return { outcome: 'not_configured' };
  const r = await call('/transfer', {
    method: 'POST',
    body: JSON.stringify({ source: 'balance', amount: o.amountMinor, recipient: o.recipientCode, reference: o.reference,
      reason: o.reason.slice(0, 100), currency: 'NGN' }),
  });
  return classifyInitiate(r);
}

/** Exported for tests: how a Paystack answer to POST /transfer is read. */
export function classifyInitiate(r: { status: number; body: any } | null): InitiateOutcome {
  if (!r || r.status === 0) return { outcome: 'unknown', reason: 'no answer', transferCode: null };
  const message = typeof r.body?.message === 'string' ? r.body.message.slice(0, 200) : '';
  if (r.status === 200 && r.body?.status === true) {
    const status = r.body?.data?.status;
    const tc = code(r.body?.data?.transfer_code);
    if (status === 'otp') return { outcome: 'otp', reason: 'transfer needs an OTP', transferCode: tc };
    return { outcome: 'accepted', transferCode: tc };
  }
  // A reference Paystack already knows means a transfer may exist: never treat it as failed.
  if (/duplicate|already|reference/i.test(message)) return { outcome: 'unknown', reason: message || 'duplicate reference', transferCode: null };
  if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 422) {
    return { outcome: 'rejected', reason: message || `refused (${r.status})` };
  }
  return { outcome: 'unknown', reason: message || `answer ${r.status}`, transferCode: null };
}

export type VerifyResult = { event: 'success' | 'failed' | 'reversed'; transferCode: string | null; amountMinor: number | null; reason: string | null };

/** A final result for this reference, or null while it is pending, not found or unreadable. */
export async function verify(reference: string): Promise<VerifyResult | null> {
  if (!riderPayoutKey() || !/^rdrpay_[0-9a-f-]{36}_[0-9]{1,2}$/.test(reference)) return null;
  const r = await call(`/transfer/verify/${encodeURIComponent(reference)}`);
  return classifyVerify(r);
}

/** Exported for tests. */
export function classifyVerify(r: { status: number; body: any } | null): VerifyResult | null {
  if (!r || r.status !== 200 || r.body?.status !== true || !r.body?.data) return null;
  const d = r.body.data;
  const event = d.status === 'success' ? 'success' : d.status === 'failed' ? 'failed' : d.status === 'reversed' ? 'reversed' : null;
  if (!event) return null;
  const amount = Number(d.amount);
  return { event, transferCode: code(d.transfer_code), amountMinor: Number.isSafeInteger(amount) ? amount : null,
    reason: typeof d.reason === 'string' ? d.reason.slice(0, 200) : null };
}
