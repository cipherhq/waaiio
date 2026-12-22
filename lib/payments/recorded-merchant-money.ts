import { derivePaymentRouting } from './payment-routing';
import { isPaystackProviderSplit } from './provider-split';

export const ROUTE_LABELS = {
  held: 'Held by Waaiio — owed to shop',
  unclassified: 'Unclassified (old record)',
  not_recorded: 'Fee not recorded',
  bank: "Paid straight to shop's bank",
  split: 'Split by provider to shop',
  own_account: "Shop's own Stripe/Paystack account",
  direct_unrecorded: 'Paid to shop directly (route not recorded)',
  conflicting: 'Conflicting recorded custody — check',
} as const;
export type RouteKind = keyof typeof ROUTE_LABELS;

export interface RecordedPayment {
  id: string;
  business_id: string | null;
  currency: string | null;
  amount: number | string;
  status?: string | null;
  refund_amount?: number | string | null;
  gateway: string | null;
  metadata: unknown;
  fee_basis: unknown;
  gateway_fee?: number | string | null;
  verified_gateway_fee?: number | string | null;
  gateway_fee_contract_version?: number | null;
  gateway_fee_claim_snapshot?: number | string | null;
  gateway_fee_claim_sealed_at?: string | null;
  waaiio_delivery_amount?: number | string | null;
  order_id?: string | null;
  tax_allocation?: unknown;
}

export interface RecordedFee {
  id?: string;
  business_id?: string | null;
  payment_id?: string | null;
  transaction_amount: number | string;
  fee_total: number | string;
  fee_percentage: number | string;
  gateway_fee: number | string | null;
  waived: boolean;
  is_direct_transfer: boolean | null;
  refunded_at: string | null;
}

export type DeliveryFeeEvidence = {
  business_id: string; payment_id: string; order_id: string; currency: string;
  fee_minor: number | string; gateway_fee_share_minor: number | string | null;
};

// The ledger stores amounts at cent/kobo precision. Validate rather than
// silently round malformed values; aggregate integer hundredths only.
export function recordedMinor(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const raw = String(value);
  if (!/^(0|[1-9]\d*)(\.\d{1,2}0*)?$/.test(raw)) return null;
  const [whole, fraction = ''] = raw.split('.');
  const amount = BigInt(whole) * BigInt(100) + BigInt(fraction.slice(0, 2).padEnd(2, '0'));
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : null;
}
export function recordedMajor(minor: number | null): number | null {
  return minor !== null && Number.isSafeInteger(minor) ? minor / 100 : null;
}

/** Per-payment custody is an immutable recorded fact; not current shop mode. */
export function routeOf(payment: Pick<RecordedPayment, 'gateway' | 'metadata' | 'fee_basis'>, fee: Pick<RecordedFee, 'is_direct_transfer'> | null): RouteKind {
  if (!fee) return 'not_recorded';
  const routing = derivePaymentRouting(payment);
  const providerSplit = isPaystackProviderSplit(payment);
  const externalRoute = payment.gateway === 'direct' || providerSplit || routing === 'byo' || routing === 'connect';
  // The ledger identifies custody, while explicit contradictory payment
  // provenance means the allocation cannot safely be reported as either route.
  if (fee.is_direct_transfer === false) return externalRoute ? 'conflicting' : 'held';
  if (fee.is_direct_transfer !== true) return 'unclassified';
  if (payment.gateway === 'direct') return 'bank';
  if (providerSplit) return routing === 'byo' || routing === 'connect' ? 'conflicting' : 'split';
  if (routing === 'byo') return 'own_account';
  if (routing === 'connect') return 'split';
  return 'direct_unrecorded';
}
export function knownCustody(route: RouteKind) {
  return route === 'held' || route === 'own_account' || route === 'split' || route === 'bank';
}

export type FeeProof = 'verified' | 'recorded' | 'unknown';
export type RecordedAmounts = {
  route: RouteKind; currency: string | null;
  gross: number | null; merchantGross: number | null; delivery: number | null;
  platformFee: number | null; providerFee: number | null; providerProof: FeeProof;
  net: number | null; refund: number | null; oldRounding: boolean;
};

export function recordedPaymentAmounts(payment: RecordedPayment, fee: RecordedFee | null, deliveryRow?: DeliveryFeeEvidence | null): RecordedAmounts {
  const route = routeOf(payment, fee);
  const currency = typeof payment.currency === 'string' && /^[A-Z]{3}$/.test(payment.currency) ? payment.currency : null;
  const gross = recordedMinor(payment.amount);
  const refund = recordedMinor(payment.refund_amount ?? 0);
  const delivery = payment.waaiio_delivery_amount == null ? 0 : recordedMinor(payment.waaiio_delivery_amount);
  const basis = { route, currency, gross, merchantGross: null, delivery, platformFee: null, providerFee: null, providerProof: 'unknown' as FeeProof, net: null, refund, oldRounding: false };
  if (!fee || !currency || gross === null || delivery === null || delivery > gross || !knownCustody(route)) return basis;
  if (payment.status && !['success', 'refunded'].includes(payment.status)) return basis;
  if (fee.business_id != null && fee.business_id !== payment.business_id) return basis;
  if (fee.payment_id != null && fee.payment_id !== payment.id) return basis;
  const merchantGross = recordedMinor(fee.transaction_amount);
  if (merchantGross === null || merchantGross !== gross - delivery) return basis;
  const ledgerPlatform = recordedMinor(fee.fee_total);
  if (ledgerPlatform === null || typeof fee.waived !== 'boolean') return { ...basis, merchantGross };
  const oldRounding = !fee.waived && ledgerPlatform === 0 && Number(fee.fee_percentage) > 0
    && merchantGross > 0 && !fee.refunded_at && refund === 0;
  const platformFee = oldRounding ? null : fee.waived ? 0 : ledgerPlatform;
  let providerFee = recordedMinor(fee.gateway_fee);
  let providerProof: FeeProof = 'unknown';
  if (route === 'bank') {
    // Only the explicit bank-transfer route establishes the zero-fee exception.
    if (platformFee !== 0 || providerFee !== 0 || delivery !== 0) providerFee = null;
    else providerProof = 'verified';
  } else {
    const verified = recordedMinor(payment.verified_gateway_fee);
    const sealed = recordedMinor(payment.gateway_fee_claim_snapshot);
    let expectedProvider = verified;
    if (delivery > 0) {
      const share = deliveryRow?.gateway_fee_share_minor == null ? null : Number(deliveryRow.gateway_fee_share_minor);
      const exactDelivery = deliveryRow && deliveryRow.payment_id === payment.id && deliveryRow.business_id === payment.business_id
        && deliveryRow.order_id === payment.order_id && deliveryRow.currency === currency
        && Number(deliveryRow.fee_minor) === delivery && share !== null && Number.isSafeInteger(share) && share >= 0;
      expectedProvider = exactDelivery && verified !== null && share !== null && share <= verified ? verified - share : null;
    }
    if (verified !== null && payment.gateway_fee_contract_version === 1 && payment.gateway_fee_claim_sealed_at
      && sealed === verified && recordedMinor(payment.gateway_fee) === verified && expectedProvider !== null && providerFee === expectedProvider) {
      providerProof = 'verified';
    } else if (delivery === 0 && payment.gateway_fee_contract_version == null && verified === null && providerFee !== null && providerFee > 0
      && (payment.gateway_fee == null || recordedMinor(payment.gateway_fee) === providerFee)) {
      providerProof = 'recorded';
    } else {
      providerFee = null;
    }
  }
  const net = payment.status !== 'refunded' && refund === 0 && !fee.refunded_at && platformFee !== null && providerFee !== null
    ? merchantGross - platformFee - providerFee : null;
  return { ...basis, merchantGross, platformFee, providerFee, providerProof, net, oldRounding };
}
