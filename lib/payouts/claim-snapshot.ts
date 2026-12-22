import type { SupabaseClient } from '@supabase/supabase-js';

type TransferMethod = 'paystack_transfer' | 'stripe_transfer';

// Server-only data returned by the locked claim. Never expose this object in
// logs, API responses or audit metadata: it includes provider destination data.
export interface PayoutClaimSnapshot {
  payout_id: string;
  business_id: string;
  account_id: string;
  claim_token: string;
  provider_key: string;
  net_amount: number;
  amount_minor: number;
  currency: string;
  transfer_method: TransferMethod;
  country_code: string;
  country_currency: string;
  country_gateway: string;
  verification_level: string;
  verification_limit_major: number;
  account_gateway: string;
  verified_at_epoch: string;
  bank_code: string | null;
  account_number: string | null;
  account_name: string | null;
  stripe_account_id: string | null;
}

interface ClaimScope {
  payoutId: string;
  businessId: string;
  accountId: string;
  netAmount: number;
  currency: string;
  transferMethod: TransferMethod;
  countryCode?: string;
  countryGateway?: string;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Only a recognizable exact claim identity may be used for the existing
// token-guarded review transition when the destination snapshot is malformed.
export function parsePayoutClaimIdentity(value: unknown, scope: Pick<ClaimScope, 'payoutId' | 'businessId' | 'accountId'>): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const snapshot = value as Partial<PayoutClaimSnapshot>;
  const token = snapshot.claim_token;
  if (snapshot.payout_id !== scope.payoutId || snapshot.business_id !== scope.businessId || snapshot.account_id !== scope.accountId
    || snapshot.provider_key !== `payout_${scope.payoutId}` || typeof token !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return null;
  return token;
}

export function parsePayoutClaimSnapshot(value: unknown, scope: ClaimScope): PayoutClaimSnapshot | null {
  if (!parsePayoutClaimIdentity(value, scope)) return null;
  const snapshot = value as PayoutClaimSnapshot;
  if (snapshot.transfer_method !== scope.transferMethod || snapshot.currency !== scope.currency
    || snapshot.net_amount !== scope.netAmount || !Number.isSafeInteger(snapshot.amount_minor) || snapshot.amount_minor < 0
    || snapshot.amount_minor !== Math.round(scope.netAmount * 100)
    || !nonempty(snapshot.country_code) || typeof snapshot.country_currency !== 'string' || !/^[A-Z]{3}$/.test(snapshot.country_currency) || !nonempty(snapshot.country_gateway) || !nonempty(snapshot.verified_at_epoch)
    || !['basic','standard','full'].includes(snapshot.verification_level) || !Number.isFinite(snapshot.verification_limit_major)
    || (scope.countryCode !== undefined && snapshot.country_code !== scope.countryCode)
    || (scope.countryGateway !== undefined && (snapshot.country_gateway !== scope.countryGateway || snapshot.country_currency !== scope.currency))) return null;
  if (snapshot.transfer_method === 'paystack_transfer') {
    if (snapshot.account_gateway !== 'paystack' || !nonempty(snapshot.bank_code) || !nonempty(snapshot.account_number) || !nonempty(snapshot.account_name)) return null;
  } else if (snapshot.account_gateway !== 'stripe' || !nonempty(snapshot.stripe_account_id)) return null;
  return snapshot;
}

// Revalidate the exact snapshot immediately before each provider emission.
// The database checks the current claim and destination under the shop lock.
export async function verifyPayoutClaimSnapshot(service: SupabaseClient, snapshot: PayoutClaimSnapshot): Promise<boolean> {
  try {
    const { data, error } = await service.rpc('svc_verify_payout_claim_snapshot', { p_snapshot: snapshot });
    return !error && data === true;
  } catch {
    return false;
  }
}

export const PAYOUT_PROVIDER_TIMEOUT_MS = 15_000;
