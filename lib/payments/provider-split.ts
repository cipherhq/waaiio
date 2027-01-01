/**
 * Was this payment split to the merchant by Paystack (custody route A)?
 *
 * Custody is a fact about one payment, decided when its charge was created, so it is
 * read from what was stored on that payment. It is never inferred from the merchant's
 * current settings: the same merchant can also have payments Waaiio really holds
 * (pay-links on Waaiio's own account, unsplit saved cards). Since #1760 a pay-link is
 * routed like every other checkout, so only its Waaiio-owned route is held.
 */
export const PAYSTACK_PROVIDER_SPLIT = 'paystack_subaccount';

/** Metadata to store when a Paystack charge is sent with a merchant subaccount. */
export function paystackSplitMarker(charge: {
  gateway: string;
  subaccountCode?: string | null;
  isByo?: boolean;
  connectAccountId?: string | null;
}): { provider_split?: typeof PAYSTACK_PROVIDER_SPLIT } {
  if (charge.gateway !== 'paystack' || !charge.subaccountCode || charge.isByo || charge.connectAccountId) return {};
  return { provider_split: PAYSTACK_PROVIDER_SPLIT };
}

interface SplitEvidence {
  gateway?: unknown;
  provider_split?: unknown;
  payment_origin?: unknown;
  provider_account_id?: unknown;
}

/** True when the stored evidence proves Paystack split this payment to the merchant. */
export function hasPaystackSplitEvidence(evidence: SplitEvidence | null | undefined): boolean {
  if (evidence?.gateway !== 'paystack') return false;
  if (evidence.provider_split === PAYSTACK_PROVIDER_SPLIT) return true;
  // Checkouts created before the marker existed: the subaccount they were sent with.
  return evidence.payment_origin === 'platform'
    && typeof evidence.provider_account_id === 'string'
    && evidence.provider_account_id.startsWith('ACCT_');
}

export function isPaystackProviderSplit(payment: { gateway?: unknown; metadata?: unknown }): boolean {
  return hasPaystackSplitEvidence({ ...(payment.metadata as SplitEvidence | null), gateway: payment.gateway });
}
