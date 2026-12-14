/**
 * Late payment part 3 (L3), F19 — no second charge.
 *
 * While an order has an unresolved `late` or `payment_review` record, the chat gives
 * no new link, bank details or saved-card charge for that order. This helper is the
 * one place that decides whether a given order is blocked; it is called at the start
 * of `process_order` (ordering.flow.ts) and as a fail-closed backstop before every
 * charge (initializePayment, charge-saved.ts, saved-payment-adapter.ts).
 *
 * Policy (r6.1 F19, §11 rows 17–18):
 * - Block an unresolved `payment_review` (any reason) or a `late` record whose reason
 *   is a closed order (`order_closed`) — the order's money cannot be used.
 * - Do NOT block an "already paid" `late` record (`paid_online` / `paid_by_transfer`):
 *   the first payment is the sale and a requested balance link must still work.
 * - `internal_review` never blocks.
 * - A read error fails closed (`error: true`); callers must refuse the charge.
 *
 * This is a plain read (check-then-act, no row lock), so it *reduces* second
 * charges rather than guaranteeing none: two attempts racing before a record
 * exists can both pass. The guarantee lives in the database — M601's stage-1
 * `FOR UPDATE` records any second arrival as its own `late` record — and this
 * guard is the fast, friendly path in front of that backstop.
 *
 * Reads only (service_role has SELECT on `late_payments`, M601). No writes.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import type { LateReason } from './late-payment-words';

/** The unresolved record that blocks a second charge for an order. */
export interface LateBlock {
  recordId: string;
  kind: 'late' | 'payment_review';
  reason: LateReason;
  createdAt: string;
}

/** Reasons that mean the order was already paid, so a second charge is still allowed. */
const ALREADY_PAID_REASONS = new Set<LateReason>(['paid_online', 'paid_by_transfer']);

/**
 * The blocking late/payment-review record for an order, or null when none blocks.
 * `error: true` means the lookup failed — the caller must fail closed and not charge.
 */
export async function findOrderLateBlock(
  supabase: SupabaseClient,
  orderId: string,
): Promise<{ block: LateBlock | null; error: boolean }> {
  // No ORDER BY: any one unresolved blocking row is enough to block the order,
  // and an order has at most one such record in practice, so the first row the
  // loop keeps is the block. (Keeping the query minimal also means it needs no
  // `.order` on the client.)
  const { data, error } = await supabase
    .from('late_payments')
    .select('id, kind, reason, created_at')
    .eq('order_id', orderId)
    .in('kind', ['late', 'payment_review'])
    .in('state', ['open', 'refund_started']);

  if (error) {
    logger.withContext({ op: 'late-payment.guard-lookup', orderId, ...safeLogErrorContext(error) })
      .error('[LATE-PAYMENT] no-second-charge lookup failed — failing closed');
    return { block: null, error: true };
  }

  for (const row of data || []) {
    const kind = row.kind as 'late' | 'payment_review';
    const reason = row.reason as LateReason;
    if (kind === 'late' && ALREADY_PAID_REASONS.has(reason)) continue; // order already paid — allowed
    return { block: { recordId: row.id as string, kind, reason, createdAt: row.created_at as string }, error: false };
  }
  return { block: null, error: false };
}
