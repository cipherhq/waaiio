import type { SupabaseClient } from '@supabase/supabase-js';

export interface InitPaymentOpts {
  supabase: SupabaseClient;
  bookingId?: string;
  orderId?: string;
  invoiceId?: string;
  reservationId?: string;
  userId: string | null;
  amount: number;
  currency: string;
  referenceCode: string;
  businessName: string;
  phone: string;
  userEmail?: string;
  callbackUrl?: string;
  /** Paystack/Flutterwave subaccount code for split payments */
  subaccountCode?: string;
  /** Stripe Connect account ID for split payments */
  stripeAccountId?: string;
  /** Square OAuth merchant ID + access token for split payments */
  squareMerchantId?: string;
  squareAccessToken?: string;
  /** Platform fee in base currency units (e.g. naira, dollars — NOT kobo/cents) */
  platformFeeAmount?: number;
  /** BYO: use business's own gateway API key instead of platform key */
  byoSecretKey?: string;
  /** BYO: platform subaccount code on the business's gateway account */
  byoPlatformSubaccount?: string;
  /** BYO: indicates this is a BYO payment (reversed split) */
  isByo?: boolean;
  /** BYO: the business ID that owns the credentials */
  byoBusinessId?: string;
  /** Paystack Connect account ID — use platform key with X-Connect-Account header */
  connectAccountId?: string;
  /** Campaign ID for donation tracking — set on payment record at creation to avoid webhook race */
  campaignId?: string;
  /** Business ID — stored on payment record for payout reconciliation */
  businessId?: string;
  /** Payment channels to show (e.g. ['card', 'bank_transfer', 'ussd']). Null = all. */
  channels?: string[];
  /** #264: Pre-created payment row ID — skip INSERT when v1 fee-policy row already exists */
  existingPaymentId?: string;
  /**
   * Taxed sales only (#980): the DB reservation allows one open attempt per sale, so
   * Stripe may give this attempt its own idempotency key. Never set for untaxed payments.
   */
  taxAttemptId?: string;
  /**
   * #381: Keep the entity's existing canonical payment_id unchanged.
   * Used for follow-on balance payments so a new pending balance checkout does
   * not replace the successful deposit payment that confirmed the booking.
   * The new payment row still keeps booking_id/invoice_id linkage.
   */
  preserveEntityPaymentLink?: boolean;
  /** M609 WD-F21: the Waaiio Delivery part of this payment, shown as its own line on the provider checkout. */
  waaiioDeliveryAmount?: number;
  /** Web checkout: skip saved-card enrollment (Owner decision Q16, #1065 exception). */
  skipSaveCard?: boolean;
  /**
   * Web checkout: a fixed close time for the provider's payment page (Unix seconds, Stripe only).
   * Fixed per order so a retry under the same idempotency key sends the same parameters.
   */
  checkoutExpiresAt?: number;
}

export interface InitPaymentResult {
  url: string;
  reference: string;
}

export interface VerifyResult {
  success: boolean;
}

export interface RefundPaymentOpts {
  gatewayReference: string;
  /** Amount to refund in base currency units (e.g. naira, dollars — NOT kobo/cents). Omit for full refund. */
  amount?: number;
  currency: string;
  reason?: string;
  metadata?: Record<string, unknown>;
  /** BYO: use business's own gateway API key */
  byoSecretKey?: string;
  /** Paystack Connect account ID */
  connectAccountId?: string;
  /** Attempt-scoped stable idempotency key (refunds.id). Used as provider request key. */
  idempotencyKey?: string;
  /** Only an ordinary recovered refund supplies this exact authority. */
  recovery?: {
    paymentAmount: number;
    destination: string | null;
    authorizePost: () => Promise<number | null>;
  };
}

/** Explicit refund outcome classification (#232). */
export type RefundOutcome =
  | 'terminal_success'     // provider confirmed completion
  | 'terminal_failure'     // provider confirmed rejection
  | 'provider_pending'     // provider accepted but not terminal
  | 'transport_unknown';   // network error, timeout, unparseable — outcome unknown

export interface RefundResult {
  success: boolean;
  /** Explicit outcome classification. Adapters MUST set this. */
  outcome: RefundOutcome;
  /** Provider's refund identifier (persisted regardless of terminal state). */
  providerRefundId?: string;
  /** Provider's raw refund lifecycle status string. */
  providerStatus?: string;
  gatewayRefundReference?: string;
  gatewayResponse?: Record<string, unknown>;
  errorMessage?: string;
}

export interface RefundStatusResult {
  providerStatus: string;
  outcome: RefundOutcome;
  providerRefundId?: string;
}

export interface PaymentGateway {
  name: 'paystack' | 'stripe' | 'flutterwave' | 'square' | 'paypal';
  initializePayment(opts: InitPaymentOpts): Promise<InitPaymentResult | null>;
  verifyPayment(supabase: SupabaseClient, reference: string, byoSecretKey?: string): Promise<boolean>;
  refundPayment(opts: RefundPaymentOpts): Promise<RefundResult>;
  /** Query the provider for the current status of a refund by its provider-side ID. */
  queryRefundStatus?(refundReference: string, opts?: { byoSecretKey?: string; connectAccountId?: string }): Promise<RefundStatusResult>;
}
