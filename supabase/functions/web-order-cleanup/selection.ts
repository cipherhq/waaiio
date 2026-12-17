/**
 * Pure rules for the web-order-cleanup Edge Function (#1201 step 2, WS-O2). No Deno or network
 * imports, so the same file runs in the Edge Function and in the node tests.
 */

/** WS-O2: unpaid web orders are released after 30 minutes. */
export const WEB_ORDER_HOLD_MINUTES = 30;
/** At most this many orders per run; the rest wait for the next 5-minute tick. */
export const MAX_ORDERS_PER_RUN = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The created_at cut-off: orders created before it are past the hold. */
export function holdCutoffIso(now: Date): string {
  return new Date(now.getTime() - WEB_ORDER_HOLD_MINUTES * 60_000).toISOString();
}

export interface CandidateOrder { id: string; channel: string | null; status: string | null; created_at: string | null }

/** Same rule as the SQL filter, applied again to every row before acting (defence in depth). */
export function isEligible(order: CandidateOrder, now: Date): boolean {
  if (!UUID_RE.test(String(order.id || ''))) return false;
  if (order.channel !== 'web' || order.status !== 'pending') return false;
  const t = Date.parse(String(order.created_at || ''));
  return Number.isFinite(t) && t <= now.getTime() - WEB_ORDER_HOLD_MINUTES * 60_000;
}

/**
 * The app route that checks the provider and cancels (Deno cannot load lib/payments).
 * Only an https app address is accepted, except localhost for local runs.
 */
export function cancelUrl(appUrl: string, orderId: string): string | null {
  let base: URL;
  try { base = new URL(appUrl); } catch { return null; }
  const local = base.hostname === 'localhost' || base.hostname === '127.0.0.1';
  if (base.protocol !== 'https:' && !(local && base.protocol === 'http:')) return null;
  if (!UUID_RE.test(orderId)) return null;
  return `${base.origin}/api/web-shop/order/${orderId}/cancel`;
}

export type RunOutcome = 'cancelled' | 'kept' | 'skipped';

/** How one cancel-route reply counts in the run summary. */
export function outcomeOf(status: number, body: { cancelled?: boolean; reason?: string } | null): RunOutcome {
  if (status === 200 && body?.cancelled === true) return 'cancelled';
  // A charge found, or the order already moved on: nothing more to do for it.
  if (body?.reason === 'payment_found' || body?.reason === 'not_pending') return 'kept';
  // Provider unreadable, payment still processing, or any error: retried on the next tick.
  return 'skipped';
}
