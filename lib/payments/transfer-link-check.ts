/**
 * A shop confirms a bank transfer while the online payment link for the same sale is still open.
 *
 * Only sales with a tax record: their online payment holds the sale until it is paid or closed, and the
 * database refuses the transfer meanwhile. So the provider is asked first, with no database lock held.
 * Only Paystack's clear "not paid" closes the link on our side; Paystack itself cannot cancel it, so a
 * payment after that is told to the shop and the admin (closed-link-notice.ts). The database functions
 * check everything again under their own locks and have the last word.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { classifyProviderCheck } from '@/app/api/web-shop/order/[id]/order-view';
import { reportFailure } from '@/lib/observability/report-failure';

// Words approved by the Owner, 2026-12-25.
const NOT_CHECKED = "We couldn't check the online payment link just now, so nothing was changed. Please try again in a few minutes. If this keeps happening, contact Waaiio support.";
const PAYING_NOW = 'The customer may be paying online right now, so nothing was changed. Please check again in a few minutes.';
const DIFFERENT_AMOUNT = 'The customer paid online for this sale, but the amount is different from what was asked. Nothing was changed. Please contact Waaiio support.';
const MORE_THAN_OWED = 'This transfer is more than what is still owed on this sale, so it was not recorded. Please check what has already been paid.';

/** The database's own refusals that the shop can act on. Any other database error stays an error. */
export const REFUSED_BY_DATABASE: Partial<Record<string, string>> = {
  tax_payment_dispatch_uncertain: PAYING_NOW, // a link is still open, for example one opened after the check
  tax_payment_exceeds_sale: MORE_THAN_OWED,
};

interface Transfer { business_id: string; order_id?: string | null; booking_id?: string | null; invoice_id?: string | null }
interface Link { id: string; status: string; gateway: string; gateway_reference: string; gateway_status: string | null }

const saleColumn = (t: Transfer) => (['order_id', 'booking_id', 'invoice_id'] as const).find(column => t[column]);

/** Asks about the sale's open payment link. Returns the words that stop the confirm, or null to go on. */
export async function checkOpenLink(service: SupabaseClient, transfer: Transfer): Promise<string | null> {
  const column = saleColumn(transfer);
  if (!column) return null;
  // A payment has a tax share only when its sale has a tax record.
  const { data, error } = await service.from('payments')
    .select('id, status, gateway, gateway_reference, gateway_status')
    .eq('business_id', transfer.business_id).eq(column, transfer[column])
    .not('tax_allocation', 'is', null).neq('gateway', 'direct')
    .in('status', ['pending', 'failed', 'success']) // a declined card is failed and still holds the sale
    .in('provider_init_state', ['dispatched', 'provider_confirmed'])
    .is('finalization_completed_at', null);
  if (error) {
    reportFailure(error, { area: 'dashboard_api', op: 'transfer_link_lookup', businessId: transfer.business_id });
    return NOT_CHECKED;
  }

  for (const link of data as Link[]) {
    if (link.gateway_status?.startsWith('provider_terminal_')) continue; // already closed
    const stop = link.status === 'success' ? await beingRecorded(service, transfer) : await askProvider(service, transfer, link);
    if (stop) return stop;
  }
  return null;
}

/**
 * The online payment is marked paid, but the sale is not updated yet. Until it is, the database would still
 * accept the transfer for a sale that owes more than this one payment, such as a booking with a deposit.
 */
const beingRecorded = async (service: SupabaseClient, transfer: Transfer) => await alreadyPaidOnline(service, transfer) ?? PAYING_NOW;

async function askProvider(service: SupabaseClient, transfer: Transfer, link: Link): Promise<string | null> {
  const report = (err: unknown, reason?: string) => reportFailure(err, {
    area: 'dashboard_api', op: 'transfer_link_check', businessId: transfer.business_id, paymentId: link.id, gateway: link.gateway,
    errorCode: reason?.split(':')[0],
  });
  try {
    const { reconcilePayment } = await import('./reconcile');
    const { providerOutcome, providerReason, lifecycle } = await reconcilePayment(service, link.id, 'cron');

    if (providerOutcome === 'skipped') return null;
    if (providerOutcome === 'not_paid') {
      const status = /^paystack_status: (abandoned|failed)$/.exec(providerReason ?? '')?.[1] as 'abandoned' | 'failed' | undefined;
      if (!status) return null; // not closed: the database refuses the transfer
      const { confirmTaxPaymentFailure } = await import('./tax-authority');
      if (await confirmTaxPaymentFailure(service, link.id, link.gateway, link.gateway_reference, status)) return null;
      // Not closed: paid or closed a moment ago. Go on only when that has finished.
      const { data: now } = await service.from('payments').select('status, finalization_completed_at').eq('id', link.id).maybeSingle();
      return now?.status === 'failed' || now?.finalization_completed_at ? null : await beingRecorded(service, transfer);
    }
    if (providerOutcome === 'verified') {
      // Recorded: the sale now refuses the transfer, unless it still owes that money.
      if (lifecycle?.stages.businessFinalized || lifecycle?.status === 'late_payment') return null;
      if (lifecycle?.status === 'processing') return await beingRecorded(service, transfer);
      report(new Error('online payment not recorded'), lifecycle?.reason);
      return /^(amount|currency)_mismatch:/.test(lifecycle?.reason ?? '') ? DIFFERENT_AMOUNT : NOT_CHECKED;
    }
    if (classifyProviderCheck({ providerOutcome, providerReason }) === 'in_flight') return PAYING_NOW;
    report(new Error('payment link not checked'), providerReason);
    return NOT_CHECKED;
  } catch (err) {
    report(err);
    return NOT_CHECKED;
  }
}

/**
 * The words for a refused transfer whose sale was already paid online and owes nothing more, or null.
 * `reason` is the database's refusal: one that says this transfer itself was confirmed is never "paid online".
 */
export async function alreadyPaidOnline(service: SupabaseClient, transfer: Transfer, reason?: unknown): Promise<string | null> {
  const column = saleColumn(transfer);
  if (!column || reason === 'status_confirmed' || reason === 'transfer_already_confirmed') return null;
  const { data: paid } = await service.from('payments')
    .select('amount, currency, paid_at')
    .eq('business_id', transfer.business_id).eq(column, transfer[column])
    .not('tax_allocation', 'is', null).neq('gateway', 'direct').eq('status', 'success')
    .order('paid_at', { ascending: false }).limit(1).maybeSingle();
  if (!paid?.paid_at) return null;

  const table = ({ order_id: 'orders', booking_id: 'bookings', invoice_id: 'invoices' } as const)[column];
  const { data: sale } = await service.from(table).select('status, total_amount')
    .eq('id', transfer[column]).eq('business_id', transfer.business_id).maybeSingle();
  const owesNothing = sale && (column === 'order_id' ? Number(paid.amount) >= Number(sale.total_amount)
    : column === 'booking_id' ? sale.status !== 'pending' : sale.status === 'paid');
  if (!owesNothing) return null;

  const { formatAmount } = await import('./late-payment-notices');
  // Bank transfers for sales with a tax record exist only in Nigeria.
  const date = new Date(paid.paid_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });
  return `The customer already paid ${formatAmount(paid.amount, paid.currency)} online for this sale on ${date}, so we did not record the bank transfer. If the transfer also reached your bank account, the customer has paid twice. Please return one of the two payments.`;
}
