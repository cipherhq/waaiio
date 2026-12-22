import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isStagingTestMode } from '@/lib/staging-test-mode';
import { requirePlatformAdmin, type PlatformAdmin } from '@/lib/admin-auth';
import type { NextRequest } from 'next/server';

// Temporary staging-only QA branch. Do not merge this module into main.
export const WEEK_CLOSE_QA_FLAG = 'staging_week_close_qa';

type Operation = 'approve' | 'confirm';
type Pin = {
  operation: Operation;
  payoutId: string;
  businessId: string;
  accountId: string;
  amountMinor: number;
  currency: 'NGN';
  providerIntegrationId: number;
  periodStart: string;
  periodEnd: string;
  coveredFrom: string;
  coveredTo: string;
  destinationSha256: string;
  evidenceSha256: string;
  issuedAt: string;
  expiresAt: string;
  transferReference?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_WINDOW_MS = 2 * 60 * 60 * 1000;
const BASE_KEYS = ['operation', 'payoutId', 'businessId', 'accountId', 'amountMinor', 'currency', 'providerIntegrationId', 'periodStart', 'periodEnd', 'coveredFrom', 'coveredTo', 'destinationSha256', 'evidenceSha256', 'issuedAt', 'expiresAt'];

function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function validInstant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

/** A pin for one exact operation. Never read it from the request or serialize it. */
export function readWeekCloseQaPin(operation: Operation, payoutId: string, at = Date.now()): Pin | null {
  if (process.env.WAAIIO_ENVIRONMENT !== 'staging' || !isStagingTestMode()
    || process.env.ENABLE_PAYOUTS === 'true'
    || !/^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(process.env.PAYSTACK_SECRET_KEY ?? '')) return null;
  const config = operation === 'approve' ? process.env.PAYOUT_WEEK_CLOSE_QA_APPROVAL_PIN : process.env.PAYOUT_WEEK_CLOSE_QA_CONFIRMATION_PIN;
  if (!config) return null;
  try {
    const value: unknown = JSON.parse(config);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const pin = value as Record<string, unknown>;
    const keys = operation === 'confirm' ? [...BASE_KEYS, 'transferReference'] : BASE_KEYS;
    if (Object.keys(pin).length !== keys.length || keys.some(key => !Object.hasOwn(pin, key))) return null;
    if (pin.operation !== operation || !uuid(pin.payoutId) || pin.payoutId.toLowerCase() !== payoutId.toLowerCase()
      || !uuid(pin.businessId) || !uuid(pin.accountId) || pin.currency !== 'NGN'
      || typeof pin.amountMinor !== 'number' || !Number.isSafeInteger(pin.amountMinor) || pin.amountMinor <= 0
      || typeof pin.providerIntegrationId !== 'number' || !Number.isSafeInteger(pin.providerIntegrationId) || pin.providerIntegrationId <= 0
      || !validDate(pin.periodStart) || !validDate(pin.periodEnd) || pin.periodStart > pin.periodEnd
      || !validInstant(pin.coveredFrom) || !validInstant(pin.coveredTo) || pin.coveredFrom >= pin.coveredTo
      || !hash(pin.destinationSha256) || !hash(pin.evidenceSha256)
      || !validInstant(pin.issuedAt) || !validInstant(pin.expiresAt)) return null;
    const issued = Date.parse(pin.issuedAt), expires = Date.parse(pin.expiresAt);
    if (issued > at || expires <= at || expires <= issued || expires - issued > MAX_WINDOW_MS) return null;
    if (operation === 'confirm' && (typeof pin.transferReference !== 'string' || !/^[!-~]{1,100}$/.test(pin.transferReference))) return null;
    return { ...pin, payoutId: pin.payoutId.toLowerCase(), businessId: pin.businessId.toLowerCase(), accountId: pin.accountId.toLowerCase() } as Pin;
  } catch { return null; }
}

function samePin(pin: Pin, current: Pin | null): boolean {
  return current !== null && BASE_KEYS.every(key => pin[key as keyof Pin] === current[key as keyof Pin])
    && pin.transferReference === current.transferReference;
}

/** Compare the exact current destination without logging or returning bank details. */
function destinationDigest(account: Record<string, unknown>): string | null {
  const keys = ['id', 'business_id', 'gateway', 'bank_code', 'account_number', 'account_name'];
  if (keys.some(key => typeof account[key] !== 'string' || !(account[key] as string).trim())) return null;
  return createHash('sha256').update(JSON.stringify(keys.map(key => account[key]))).digest('hex');
}

type Payout = { id?: unknown; business_id: unknown; payout_account_id: unknown; net_amount: unknown; currency: unknown; status: unknown; transfer_method: unknown; flags?: unknown; period_start?: unknown; period_end?: unknown; covered_from?: unknown; covered_to?: unknown; hold_reason?: unknown };

export function weekCloseQaPayoutMatches(pin: Pin, payout: Payout, transferMethod: unknown, reference?: unknown): boolean {
  if (!samePin(pin, readWeekCloseQaPin(pin.operation, pin.payoutId)) || transferMethod !== 'manual_bank'
    || payout.id !== pin.payoutId || payout.business_id !== pin.businessId || payout.payout_account_id !== pin.accountId
    || payout.currency !== pin.currency || payout.net_amount == null || !Number.isFinite(Number(payout.net_amount))
    || Math.round(Number(payout.net_amount) * 100) !== pin.amountMinor
    || payout.period_start !== pin.periodStart || payout.period_end !== pin.periodEnd
    || typeof payout.covered_from !== 'string' || Date.parse(payout.covered_from) !== Date.parse(pin.coveredFrom)
    || typeof payout.covered_to !== 'string' || Date.parse(payout.covered_to) !== Date.parse(pin.coveredTo)
    || !Array.isArray(payout.flags) || !payout.flags.some(flag => flag?.type === WEEK_CLOSE_QA_FLAG)) return false;
  if (pin.operation === 'approve') return payout.status === 'held' && payout.transfer_method == null && payout.hold_reason === 'first_payout_new_sum';
  return payout.status === 'approved' && payout.transfer_method === 'manual_bank' && reference === pin.transferReference;
}

/** Final fresh scope fence, before the existing canonical mutation. All reads only. */
export async function authorizeWeekCloseQaMutation(db: SupabaseClient, pin: Pin, reference?: unknown): Promise<boolean> {
  try {
    if (!samePin(pin, readWeekCloseQaPin(pin.operation, pin.payoutId))) return false;
    const [payout, business, destination] = await Promise.all([
      db.from('business_payouts').select('id,business_id,payout_account_id,net_amount,currency,status,transfer_method,flags,period_start,period_end,covered_from,covered_to,hold_reason').eq('id', pin.payoutId).eq('business_id', pin.businessId).maybeSingle(),
      db.from('businesses').select('id,name,status,country_code,payout_mode,verification_level').eq('id', pin.businessId).maybeSingle(),
      db.from('payout_accounts').select('id,business_id,gateway,bank_code,account_number,account_name,is_active,verified_at').eq('id', pin.accountId).eq('business_id', pin.businessId).maybeSingle(),
    ]);
    if (payout.error || business.error || destination.error || !payout.data || !business.data || !destination.data) return false;
    const b = business.data, a = destination.data;
    return b.id === pin.businessId && b.name === 'TEST – Lagos Kitchen' && b.status === 'active'
      && b.country_code === 'NG' && b.payout_mode === 'platform_managed' && ['basic', 'standard', 'full'].includes(b.verification_level)
      && a.id === pin.accountId && a.business_id === pin.businessId && a.gateway === 'paystack'
      && a.is_active === true && !!a.verified_at && destinationDigest(a) === pin.destinationSha256
      && weekCloseQaPayoutMatches(pin, payout.data, 'manual_bank', reference);
  } catch { return false; }
}

/** The same current native AAL2 actor/session must still be valid after step-up. */
export async function currentWeekCloseQaAdmin(request: NextRequest, admin: PlatformAdmin): Promise<boolean> {
  if (admin.aal !== 'aal2' || admin.role !== 'admin' || !admin.sessionId) return false;
  try {
    const current = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    return current?.id === admin.id && current.sessionId === admin.sessionId && current.aal === 'aal2' && current.role === 'admin';
  } catch { return false; }
}
