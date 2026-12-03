/**
 * One sum for payouts (refund fix PR 4): every figure, and every payout that is
 * created, comes from the database (private.payout_figures and
 * private.create_payout, M571–M579, reached through public.svc_* wrappers).
 * Nothing here adds up fees, refunds or payouts itself.
 *
 * Waaiio-held money is decided per sale by its own fee row
 * (platform_fees.is_direct_transfer = false), never by the shop's current
 * payout mode, so a shop now on split is still paid its held money (created
 * held by the database).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { getCurrencyCode, type CountryCode } from '@/lib/constants';
import { localWeekStartUtc, type PayoutPeriod } from '@/lib/payouts/period';

type Service = SupabaseClient;

/** What private.payout_figures returns (amounts in whole units), or its refusal. */
export type PayoutFigures = {
  owed_now: number; debt_view: number; hold_back: number; withheld: number; outside_refunds: number;
  sales: number; platform_fees: number; gateway_fees: number; lines: number; payouts: number;
  payable?: number; owed_at_week_end?: number; owed_now_without_payout?: number;
};
export type FiguresResult = PayoutFigures | { refused: string };

export function figuresRefused(f: FiguresResult): f is { refused: string } {
  return typeof (f as { refused?: unknown }).refused === 'string';
}

/** The figures for one shop and currency (and payout, when given). Throws on a database error. */
export async function payoutFigures(service: Service, businessId: string, currency: string, payoutId?: string): Promise<FiguresResult> {
  const { data, error } = await service.rpc('svc_payout_figures', {
    p_business_id: businessId, p_currency: currency, p_payout_id: payoutId ?? null,
  });
  if (error) throw new Error(`payout_figures_failed: ${error.message}`);
  const raw = (data ?? {}) as Record<string, unknown>;
  if (typeof raw.refused === 'string') return { refused: raw.refused };
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = Number(v);
  return out as unknown as PayoutFigures;
}

/**
 * The minimum payout for a shop's home currency, in whole units. A saved 0
 * means no minimum (the old `|| 5000` turned 0 into 5,000). Other currencies
 * have no minimum here; they are held for currency review.
 */
export const DEFAULT_MINIMUM_PAYOUT: Record<string, number> = { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 };
export function minimumPayout(saved: Record<string, number> | undefined, countryCode: string | null | undefined, currency: string): number {
  const cc = countryCode || 'NG';
  let home: string | undefined;
  try { home = getCurrencyCode(cc as CountryCode); } catch { home = undefined; }
  if (!home || currency !== home) return 0;
  const value = saved?.[cc];
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return DEFAULT_MINIMUM_PAYOUT[cc] ?? 5000;
}

/** Shop and currency pairs that have Waaiio-held sales, with each currency's oldest held sale time. */
export async function heldSaleCurrencies(service: Service, businessId: string): Promise<Map<string, { oldest: string }>> {
  const fees: { payment_id: string | null; created_at: string }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await service.from('platform_fees')
      .select('payment_id, created_at')
      .eq('business_id', businessId)
      .eq('is_direct_transfer', false)
      // id breaks ties, so offset pages are stable when sales share a time.
      .order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`held_sales_read_failed: ${error.message}`);
    fees.push(...(data ?? []) as typeof fees);
    if ((data ?? []).length < 1000) break;
  }
  const ids = [...new Set(fees.map(f => f.payment_id).filter((id): id is string => !!id))];
  const currencyOf = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await service.from('payments').select('id, currency').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(`held_sales_read_failed: ${error.message}`);
    for (const p of (data ?? []) as { id: string; currency: string | null }[]) if (p.currency) currencyOf.set(p.id, p.currency);
  }
  const out = new Map<string, { oldest: string }>();
  for (const f of fees) {
    const currency = f.payment_id ? currencyOf.get(f.payment_id) : undefined;
    // A fee row without a payment or currency makes the figures refuse; the
    // shop is still listed (with the home currency it reads 'old records').
    const key = currency ?? '';
    const seen = out.get(key);
    if (!seen || f.created_at < seen.oldest) out.set(key, { oldest: f.created_at });
  }
  return out;
}

/** Local calendar date (YYYY-MM-DD) of an instant in a timezone. */
function localDate(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

export type NextRange =
  | { ok: true; periodStart: string; periodEnd: string; coveredFrom: string; coveredTo: string }
  | { ok: false; reason: 'nothing_new' };

/**
 * The dates the next payout for a shop and currency covers (F23, AT-10b): from
 * where the latest payout that was not stopped ended, or, with none, from the
 * start (local Monday 00:00) of the week of the shop's oldest held sale in that
 * currency (contract reading 3); to the end of the preceding
 * completed week. Rejected and failed payouts count as covered (a rejected
 * week is not remade; its money joins the next payout through the figures).
 */
export async function nextCoveredRange(
  service: Service, businessId: string, currency: string, period: PayoutPeriod, timezone: string, oldestSale: string | null,
): Promise<NextRange> {
  // The latest end of a payout that was not stopped: the newest covered_to, or
  // for older rows without one the day after period_end. Two single-row reads,
  // so a long payout history is never cut off by the API's row cap.
  const base = () => service.from('business_payouts').select('covered_to, period_end')
    .eq('business_id', businessId).eq('currency', currency)
    .is('stopped_by_refund_id', null).is('stopped_by_outside_event_id', null);
  const [ranged, legacy] = await Promise.all([
    base().not('covered_to', 'is', null).order('covered_to', { ascending: false }).limit(1),
    base().is('covered_to', null).order('period_end', { ascending: false }).limit(1),
  ]);
  if (ranged.error || legacy.error) throw new Error(`payout_history_read_failed: ${(ranged.error ?? legacy.error)!.message}`);
  let fromMs = -Infinity;
  for (const r of [...(ranged.data ?? []), ...(legacy.data ?? [])] as { covered_to: string | null; period_end: string }[]) {
    const end = r.covered_to ? Date.parse(r.covered_to) : Date.parse(`${r.period_end}T00:00:00Z`) + 86400000;
    if (end > fromMs) fromMs = end;
  }
  if (fromMs === -Infinity) {
    if (!oldestSale) return { ok: false, reason: 'nothing_new' };
    // With no payout that was not stopped there is nothing this range can
    // overlap (create_payout's week_exists counts only those).
    const weekStart = localWeekStartUtc(new Date(oldestSale), timezone);
    if (!weekStart) return { ok: false, reason: 'nothing_new' };
    fromMs = Date.parse(weekStart);
  }
  const toMs = Date.parse(period.queryEnd);
  if (!(fromMs < toMs)) return { ok: false, reason: 'nothing_new' };
  const coveredFrom = new Date(fromMs).toISOString();
  return { ok: true, periodStart: localDate(coveredFrom, timezone), periodEnd: period.periodEnd, coveredFrom, coveredTo: period.queryEnd };
}

export type CreateInput = {
  businessId: string; currency: string; periodStart: string; periodEnd: string; coveredFrom: string; coveredTo: string;
  status: 'pending' | 'held'; flags: unknown[]; payoutAccountId: string | null; autoGenerated: boolean; minimumAmount: number;
};
export type Created = { payout_id: string; status: string; hold_reason: string | null; net_amount: number; gross_amount: number; platform_fee: number; gateway_fee: number };
export type CreateResult = { ok: true; payout: Created } | { ok: false; reason: string };

/**
 * Create a payout from the one sum. The database works out the amounts under
 * the shop lock, refuses with a reason (never guesses), and may create it held
 * (first payout under the sum, money from a payout that did not go through, a
 * shop now on split). A refusal is returned, not thrown.
 */
export async function createPayoutFromSum(service: Service, input: CreateInput): Promise<CreateResult> {
  const { data, error } = await service.rpc('svc_create_payout', { p: {
    business_id: input.businessId, currency: input.currency,
    period_start: input.periodStart, period_end: input.periodEnd,
    covered_from: input.coveredFrom, covered_to: input.coveredTo,
    status: input.status, flags: input.flags, payout_account_id: input.payoutAccountId,
    auto_generated: input.autoGenerated, minimum_amount: input.minimumAmount,
  } });
  if (error) {
    const m = /payout_create_refused: ([a-z_]+)/.exec(error.message || '');
    if (m) return { ok: false, reason: m[1] };
    throw new Error(`create_payout_failed: ${error.message}`);
  }
  const p = data as Record<string, unknown>;
  return { ok: true, payout: {
    payout_id: String(p.payout_id), status: String(p.status), hold_reason: (p.hold_reason as string | null) ?? null,
    net_amount: Number(p.net_amount), gross_amount: Number(p.gross_amount),
    platform_fee: Number(p.platform_fee), gateway_fee: Number(p.gateway_fee),
  } };
}

/**
 * Admin list reasons (N7) for a shop and currency that got no payout. Figure
 * refusals keep their own codes (old_records, currency_review,
 * deferred_refunds, accounting_hold); a create refusal gives its reason
 * (below_minimum included, N7 "below the minimum"). Reasons that only mean
 * "nothing to do yet" are not listed.
 */
export const QUIET_REASONS = new Set(['nothing_to_pay', 'nothing_new', 'week_not_finished']);
