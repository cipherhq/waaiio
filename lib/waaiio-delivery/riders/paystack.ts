/**
 * WD-F46/F56 and Release Gate V2 §4 (Paystack resolve-account): a rider's bank account is checked with Paystack
 * "resolve account number" on the server; the resolved name is stored and compared with the rider's ID name, and a
 * mismatch goes to admin review, never straight to approval. A transfer recipient is created on Waaiio's own Paystack
 * account so PR-6 can pay it; nothing here moves money.
 *
 * The key is PAYSTACK_RIDER_PAYOUT_SECRET_KEY (Waaiio's own account, never a merchant's). Without it every call
 * fails closed. Calls time out after 8 seconds.
 */

const BASE = 'https://api.paystack.co';

export type PaystackResult<T> = { ok: true; value: T } | { ok: false; reason: 'not_configured' | 'not_found' | 'unavailable' };

function key(): string | null {
  const k = process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY;
  return k && /^sk_(test|live)_/.test(k) ? k : null;
}

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any } | null> {
  const k = key();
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

export interface Bank { code: string; name: string }

let bankCache: { banks: Bank[]; at: number } | null = null;
const BANK_TTL_MS = 6 * 60 * 60 * 1000;

/** Nigerian banks that take NUBAN transfers (cached 6 hours). */
export async function listBanks(): Promise<PaystackResult<Bank[]>> {
  if (bankCache && Date.now() - bankCache.at < BANK_TTL_MS) return { ok: true, value: bankCache.banks };
  if (!key()) return { ok: false, reason: 'not_configured' };
  const r = await call('/bank?country=nigeria&currency=NGN&type=nuban&perPage=100');
  if (!r || r.status !== 200 || !r.body?.status || !Array.isArray(r.body.data)) return { ok: false, reason: 'unavailable' };
  const banks: Bank[] = r.body.data
    .filter((b: any) => typeof b?.code === 'string' && typeof b?.name === 'string' && b.active !== false && b.is_deleted !== true)
    .map((b: any) => ({ code: b.code, name: b.name }));
  bankCache = { banks, at: Date.now() };
  return { ok: true, value: banks };
}

/** Test hook: forget the cached bank list. */
export function clearBankCache() { bankCache = null; }

const simplify = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(BANK|PLC|LIMITED|LTD|NIGERIA|MFB|MICROFINANCE)/g, '');

/** The banks whose name matches what the rider typed (exact first, then contains). */
export function findBanks(banks: Bank[], typed: string): Bank[] {
  const t = simplify(typed);
  if (t.length < 2) return [];
  const exact = banks.filter(b => simplify(b.name) === t);
  if (exact.length) return exact;
  return banks.filter(b => simplify(b.name).includes(t) || (t.length >= 4 && t.includes(simplify(b.name)) && simplify(b.name).length >= 3));
}

/** The account holder's name as the bank knows it. */
export async function resolveAccount(accountNumber: string, bankCode: string): Promise<PaystackResult<string>> {
  if (!/^[0-9]{10}$/.test(accountNumber) || !/^[0-9A-Za-z]{2,10}$/.test(bankCode)) return { ok: false, reason: 'not_found' };
  if (!key()) return { ok: false, reason: 'not_configured' };
  const r = await call(`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`);
  if (!r || r.status === 0 || r.status >= 500 || r.status === 429) return { ok: false, reason: 'unavailable' };
  const name = r.body?.data?.account_name;
  if (r.status !== 200 || !r.body?.status || typeof name !== 'string' || name.trim().length < 2) return { ok: false, reason: 'not_found' };
  return { ok: true, value: name.trim().replace(/\s+/g, ' ').slice(0, 120) };
}

/** A NUBAN transfer recipient on Waaiio's account (RCP_…). Paystack returns the same code for the same account. */
export async function createRecipient(name: string, accountNumber: string, bankCode: string): Promise<PaystackResult<string>> {
  if (!key()) return { ok: false, reason: 'not_configured' };
  const r = await call('/transferrecipient', {
    method: 'POST',
    body: JSON.stringify({ type: 'nuban', name: name.slice(0, 120), account_number: accountNumber, bank_code: bankCode, currency: 'NGN' }),
  });
  const code = r?.body?.data?.recipient_code;
  if (!r || r.status === 0 || r.status >= 500 || r.status === 429) return { ok: false, reason: 'unavailable' };
  if ((r.status !== 200 && r.status !== 201) || typeof code !== 'string' || !/^RCP_[A-Za-z0-9]{4,40}$/.test(code)) {
    return { ok: false, reason: 'not_found' };
  }
  return { ok: true, value: code };
}
