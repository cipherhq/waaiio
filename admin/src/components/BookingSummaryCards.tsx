import type { PaidState } from '@/hooks/usePaidSummaries';
import { viewFor } from '@/components/PaidAmounts';
import { formatByCurrency, type ByCurrency } from '@/lib/moneyByCurrency';

export interface BookingCardRow {
  total: number | null;
  /** The record's currency (the shop country's), or null when unknown. */
  currency: string | null;
  status: string;
  state: PaidState;
}

type Cards = { status: 'loading' } | { status: 'error' } | { status: 'ready'; booked: ByCurrency; paid: ByCurrency; due: ByCurrency };

const add = (sums: ByCurrency, currency: string | null, amount: number) => sums.set(currency, (sums.get(currency) || 0) + amount);

/**
 * F11 (admin redesign, Owner Q5 "yes"): Booked value, Paid and Still to pay for
 * the bookings on the current page, worked out from the same Paid/Due each row
 * shows (no new reads):
 * - Booked value: totals of rows not tagged Cancelled, Refunded or No charge;
 * - Paid: net paid (the canonical rule), every row;
 * - Still to pay: the rows' Due; rows showing "—" or "Check — different
 *   currency" have no Due and are skipped.
 * One line per currency, never one summed figure. Any row that failed to load
 * makes all three say "Couldn't load", never 0.
 */
export function bookingCards(rows: readonly BookingCardRow[]): Cards {
  if (rows.some(r => r.state.state === 'error')) return { status: 'error' };
  if (rows.some(r => r.state.state === 'loading')) return { status: 'loading' };
  const booked: ByCurrency = new Map();
  const paid: ByCurrency = new Map();
  const due: ByCurrency = new Map();
  for (const r of rows) {
    const view = viewFor(r.state, r.total, r.currency, r.status);
    if (!view) return { status: 'error' };
    const currency = r.currency ? r.currency.toUpperCase() : null;
    if (!['cancelled', 'refunded', 'no_charge'].includes(view.tag)) add(booked, currency, Number(r.total ?? 0));
    for (const [c, amount] of Object.entries(view.paid)) add(paid, c.toUpperCase(), amount);
    if (r.state.state === 'ready' && r.state.summary.unknown_currency_paid > 0) add(paid, null, r.state.summary.unknown_currency_paid);
    if (view.due != null) add(due, currency, view.due);
  }
  return { status: 'ready', booked, paid, due };
}

/** One line per currency; labelled with codes when more than one currency shows. */
function lines(sums: ByCurrency): string[] {
  const known = [...sums.keys()].filter((c): c is string => c !== null);
  if (sums.size === 0) return ['—'];
  // With a single currency it is the "home" one (unlabelled); otherwise every line names its code.
  return formatByCurrency(sums, known.length === 1 ? known[0] : '');
}

export function BookingSummaryCards({ rows }: { rows: readonly BookingCardRow[] }) {
  const cards = bookingCards(rows);
  const card = (label: string, sums: ByCurrency | null) => (
    <div className="rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800" data-testid="booking-card">
      <p className="text-xs font-medium text-gray-500">{label} <span className="text-gray-400">· this page</span></p>
      <p className="mt-1 text-xl font-bold text-gray-900 dark:text-gray-100">
        {cards.status === 'loading' && <span className="text-gray-400">Loading…</span>}
        {cards.status === 'error' && <span className="text-red-600">Couldn't load</span>}
        {cards.status === 'ready' && sums && lines(sums).map((line, i) => <span key={i} className="block">{line}</span>)}
      </p>
    </div>
  );
  return (
    <section aria-label="Bookings on this page" className="mt-6 grid gap-4 sm:grid-cols-3">
      {card('Booked value', cards.status === 'ready' ? cards.booked : null)}
      {card('Paid', cards.status === 'ready' ? cards.paid : null)}
      {card('Still to pay', cards.status === 'ready' ? cards.due : null)}
    </section>
  );
}
