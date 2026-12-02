import { logger } from '@/lib/logger';

interface HeldFeePayment {
  id: string;
  amount: number;
  currency: string;
  metadata: Record<string, unknown> | null;
}

const hasTwoDecimals = (currency: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === 2;

/**
 * What Stripe charged for a payment held in Waaiio's own Stripe account, in the
 * payment's currency. Undefined when it is not Waaiio's payment or when Stripe's own
 * figures do not prove the fee: never an estimate, and never a reason to stop the payment.
 */
export async function fetchHeldStripeFee(payment: HeldFeePayment, paymentIntentId?: string): Promise<number | undefined> {
  const meta = payment.metadata || {};
  const waaiioHeld = (meta.payment_origin ?? 'platform') === 'platform' && meta.byo !== true && meta.connect !== true;
  if (!waaiioHeld || !paymentIntentId?.startsWith('pi_') || !process.env.STRIPE_SECRET_KEY) return undefined;

  const unknown = (reason: string) => {
    logger.withContext({ op: 'stripe-held-fee', paymentId: payment.id }).warn(`[STRIPE-FEE] Fee not recorded: ${reason}`);
    return undefined;
  };
  try {
    const response = await fetch(
      `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.balance_transaction`,
      { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` }, signal: AbortSignal.timeout(10000) },
    );
    if (!response.ok) return unknown(`stripe_http_${response.status}`);
    const intent = await response.json();
    if (intent.transfer_data) return undefined; // Destination charge: not Waaiio's to settle.

    const charge = intent.latest_charge;
    const balance = charge?.balance_transaction;
    if (!balance || typeof balance !== 'object') return unknown('balance_transaction_not_ready');

    const currency = String(charge.currency).toUpperCase();
    const settlement = String(balance.currency).toUpperCase();
    if (currency !== payment.currency || charge.amount !== Math.round(payment.amount * 100)
        || !Number.isInteger(balance.fee) || balance.fee < 0 || !Number.isInteger(balance.amount)) {
      return unknown('inconsistent_stripe_amounts');
    }
    if (!hasTwoDecimals(currency) || !hasTwoDecimals(settlement)) return unknown('unsupported_currency');

    // Stripe: charge amount x exchange_rate = settled amount, both in smallest units.
    const rate = settlement === currency ? 1 : balance.exchange_rate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return unknown('no_exchange_rate');
    if (Math.abs(charge.amount * rate - balance.amount) > 1) return unknown('inconsistent_exchange_rate');
    return Math.round(balance.fee / rate) / 100;
  } catch {
    return unknown('stripe_unavailable');
  }
}
