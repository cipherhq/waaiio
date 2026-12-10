/**
 * Waaiio's money for the admin Dashboard (requirements r5: B5, B7, S4, S6,
 * S11, S16, S17, S19, S21; Owner Q1 A, Q2 C, Q3 A).
 *
 * One server sum: the read-only SQL function `svc_admin_platform_money` (M592)
 * adds up fees, the recorded reseller share, plan payments and customer
 * payments per currency in integer cents. This file only shapes its answer:
 *   - the four fixed currencies always appear, 0 when empty (Q1 A);
 *   - any other valid ISO code is its own "Other currencies" line (F16b);
 *   - fees with no payment, or an invalid code, are "currency not recorded";
 *   - nothing is ever added across currencies or converted.
 * Revenue = fees + plans. Messaging is not counted until its records are
 * verified (S19): `messaging` is null. The reseller share is part of the fees,
 * shown for information, never subtracted (Q3 A). It is the share recorded on
 * each fee (refunds lower the fee but never the recorded share, M570), so its
 * basis is `recorded_before_refunds`; fully refunded fees are left out.
 *
 * Read only. Called with the service client from admin/finance-only route parts.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeCurrency, UNKNOWN_CURRENCY } from '@/shared/reseller-money';
import { trend, type Trend, type Window } from '@/lib/admin/dashboard-periods';

/** The currencies that always get a card (Owner Q1 A). Not from countries.is_active (S11). */
export const DASHBOARD_CURRENCIES = ['NGN', 'USD', 'GBP', 'CAD'] as const;
export const RESELLER_SHARE_BASIS = 'recorded_before_refunds' as const;

/** Cents for one currency, as returned by the SQL function. */
export type MoneyCents = { fees: number; reseller_share: number; plans: number; customer_payments: number };
type SqlLine = MoneyCents & { currency: string | null };
type SqlBucket = SqlLine & { bucket: string };
type SqlShop = Omit<MoneyCents, 'reseller_share'> & { business_id: string; name: string | null; currency: string | null };
export type SqlMoney = { currencies: SqlLine[]; buckets: SqlBucket[]; shops: SqlShop[] };

const ZERO: MoneyCents = { fees: 0, reseller_share: 0, plans: 0, customer_payments: 0 };

/** A valid three-letter code, else null ("currency not recorded"), as S4. */
export function currencyKey(code: unknown): string | null {
  const c = normalizeCurrency(code);
  return c !== UNKNOWN_CURRENCY && /^[A-Z]{3}$/.test(c) ? c : null;
}

const int = (v: unknown, what: string) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`platform_money_bad_${what}`);
  return n;
};
const cents = (l: Partial<MoneyCents>): MoneyCents => ({
  fees: int(l.fees ?? 0, 'fees'), reseller_share: int(l.reseller_share ?? 0, 'share'),
  plans: int(l.plans ?? 0, 'plans'), customer_payments: int(l.customer_payments ?? 0, 'payments'),
});
const add = (a: MoneyCents, b: MoneyCents): MoneyCents => ({
  fees: a.fees + b.fees, reseller_share: a.reseller_share + b.reseller_share,
  plans: a.plans + b.plans, customer_payments: a.customer_payments + b.customer_payments,
});

/** Calls the SQL function. Throws on any error, so a figure is never built from a failed read. */
export async function readPlatformMoney(
  db: SupabaseClient,
  args: { window: Window; tz: string; bucket?: 'day' | 'week' | 'month' | null; topShops?: number },
): Promise<SqlMoney> {
  const { data, error } = await db.rpc('svc_admin_platform_money', {
    p_from: args.window.from === null ? null : new Date(args.window.from).toISOString(),
    p_to: new Date(args.window.to).toISOString(),
    p_tz: args.tz,
    p_bucket: args.bucket ?? null,
    p_top_shops: args.topShops ?? 0,
  });
  if (error || !data || typeof data !== 'object') throw new Error('platform_money_read_failed');
  const d = data as Partial<SqlMoney>;
  if (!Array.isArray(d.currencies) || !Array.isArray(d.buckets) || !Array.isArray(d.shops)) throw new Error('platform_money_bad_shape');
  return d as SqlMoney;
}

/** Per-currency cents, merged by the S4 key (the SQL already normalises; this re-checks). */
export function byCurrency(lines: readonly SqlLine[]): Map<string | null, MoneyCents> {
  const out = new Map<string | null, MoneyCents>();
  for (const l of lines) {
    const k = currencyKey(l.currency);
    out.set(k, add(out.get(k) ?? ZERO, cents(l)));
  }
  return out;
}

const major = (c: number) => c / 100;

export type MoneyLine = {
  currency: string | null;
  /** Waaiio revenue = fees + plans while messaging is not verified. */
  total: number;
  fees: number;
  plans: number;
  messaging: null;
  reseller_share: number;
  reseller_share_basis: typeof RESELLER_SHARE_BASIS;
  customer_payments: number;
  previous: { total: number; fees: number; plans: number; customer_payments: number } | null;
  trend: { total: Trend; fees: Trend; plans: Trend; customer_payments: Trend } | null;
};

function line(currency: string | null, now: MoneyCents, prev: MoneyCents | null, withPrevious: boolean): MoneyLine {
  const total = now.fees + now.plans;
  const p = withPrevious ? (prev ?? ZERO) : null;
  return {
    currency,
    total: major(total),
    fees: major(now.fees),
    plans: major(now.plans),
    messaging: null,
    reseller_share: major(now.reseller_share),
    reseller_share_basis: RESELLER_SHARE_BASIS,
    customer_payments: major(now.customer_payments),
    previous: p ? { total: major(p.fees + p.plans), fees: major(p.fees), plans: major(p.plans), customer_payments: major(p.customer_payments) } : null,
    trend: p ? {
      total: trend(total, p.fees + p.plans),
      fees: trend(now.fees, p.fees),
      plans: trend(now.plans, p.plans),
      customer_payments: trend(now.customer_payments, p.customer_payments),
    } : null,
  };
}

export type MoneyCards = { currencies: MoneyLine[]; other_currencies: MoneyLine[]; not_recorded: MoneyLine | null };

/**
 * The cards: the four fixed currencies always; other valid codes and "not
 * recorded" only when they have something in either period. Money is compared
 * only within the same currency.
 */
export function moneyCards(current: SqlMoney, previous: SqlMoney | null): MoneyCards {
  const now = byCurrency(current.currencies);
  const prev = previous ? byCurrency(previous.currencies) : null;
  const withPrev = prev !== null;
  const fixed = new Set<string>(DASHBOARD_CURRENCIES);
  const others = [...new Set([...now.keys(), ...(prev?.keys() ?? [])])]
    .filter((k): k is string => k !== null && !fixed.has(k)).sort();
  const hasNotRecorded = now.has(null) || !!prev?.has(null);
  return {
    currencies: DASHBOARD_CURRENCIES.map(c => line(c, now.get(c) ?? ZERO, prev?.get(c) ?? null, withPrev)),
    other_currencies: others.map(c => line(c, now.get(c) ?? ZERO, prev?.get(c) ?? null, withPrev)),
    not_recorded: hasNotRecorded ? line(null, now.get(null) ?? ZERO, prev?.get(null) ?? null, withPrev) : null,
  };
}

/** Weekly revenue per fixed currency (F44): one value per listed week, empty weeks 0. */
export function weeklySeries(series: SqlMoney, weeks: readonly string[]) {
  const out: Record<string, Array<{ week: string; total: number; fees: number; plans: number; customer_payments: number }>> = {};
  for (const c of DASHBOARD_CURRENCIES) {
    const per = new Map<string, MoneyCents>();
    for (const b of series.buckets) if (currencyKey(b.currency) === c) per.set(b.bucket, add(per.get(b.bucket) ?? ZERO, cents(b)));
    out[c] = weeks.map(week => {
      const v = per.get(week) ?? ZERO;
      return { week, total: major(v.fees + v.plans), fees: major(v.fees), plans: major(v.plans), customer_payments: major(v.customer_payments) };
    });
  }
  return out;
}

/** Top shops per fixed currency (F45): Waaiio revenue = fees + plans, never mixed across currencies. */
export function topShops(current: SqlMoney, limit = 5) {
  const out: Record<string, Array<{ business_id: string; name: string; revenue: number; fees: number; plans: number; customer_payments: number }>> = {};
  for (const c of DASHBOARD_CURRENCIES) {
    out[c] = current.shops
      .filter(s => currencyKey(s.currency) === c)
      .map(s => ({ s, v: cents({ ...s, reseller_share: 0 }) }))
      .sort((a, b) => (b.v.fees + b.v.plans) - (a.v.fees + a.v.plans) || a.s.business_id.localeCompare(b.s.business_id))
      .slice(0, limit)
      .map(({ s, v }) => ({
        business_id: s.business_id, name: s.name || 'Unknown',
        revenue: major(v.fees + v.plans), fees: major(v.fees), plans: major(v.plans), customer_payments: major(v.customer_payments),
      }));
  }
  return out;
}

/**
 * The admin Finance and Accounts money (M594 `svc_admin_finance_money`; item 2
 * SF-1/SF-2, Owner Q1 A, Q2 A, Q3 A). The same rules as M592 for fees, plans
 * and customer payments, plus gross, refunds, provider fees, payouts and the
 * breakdowns, every figure in its own currency (null = not recorded). Amounts
 * come back in integer cents; counts are plain integers. Throws on any error.
 */
export type FinanceMoneyArgs = { from: string | null; to: string | null; tz: string; businessId?: string | null; country?: string | null };
export type FinanceTotals = {
  currency: string | null; fees: number; reseller_share: number; plans: number; customer_payments: number;
  fees_direct: number; fees_gateway: number; provider_fees: number; gross: number; payments: number;
  refunded_on_payments: number; refunds: number;
  /** M609: Waaiio Delivery refunds sent (Waaiio's own money; never in refunds / refunded_on_payments). */
  delivery_refunds: number;
};
export type FinanceMoney = {
  currencies: FinanceTotals[];
  payouts: Array<{ currency: string | null; paid_out: number; outstanding: number }>;
  months: Array<{ month: string; currency: string | null; transactions: number; gross: number; refunds: number; delivery_refunds: number; fees: number }>;
  payment_status: Array<{ status: string; currency: string | null; count: number; amount: number }>;
  payout_status: Array<{ status: string; currency: string | null; count: number; amount: number }>;
  gateways: Array<{ gateway: string | null; currency: string | null; count: number; amount: number }>;
  categories: Array<{ category: string | null; currency: string | null; count: number; amount: number }>;
  countries: Array<{ country: string | null; currency: string | null; count: number; amount: number }>;
  /** M609: refunds of the Waaiio Delivery part (Waaiio's own money; never in refunds / refunded_on_payments), sent ones. */
  waaiio_delivery_refunds: Array<{ currency: string; count: number; amount: number }>;
};
const FINANCE_KEYS = ['currencies', 'payouts', 'months', 'payment_status', 'payout_status', 'gateways', 'categories', 'countries',
  'waaiio_delivery_refunds'] as const;

export async function readFinanceMoney(db: SupabaseClient, args: FinanceMoneyArgs): Promise<FinanceMoney> {
  const { data, error } = await db.rpc('svc_admin_finance_money', {
    p_from: args.from, p_to: args.to, p_tz: args.tz,
    p_business_id: args.businessId ?? null, p_country: args.country ?? null,
  });
  if (error || !data || typeof data !== 'object') throw new Error('finance_money_read_failed');
  const d = data as Record<string, unknown>;
  if (!FINANCE_KEYS.every(k => Array.isArray(d[k]))) throw new Error('finance_money_bad_shape');
  return d as FinanceMoney;
}

/** Cents to major units for the named money fields of each row; every other field is kept. */
export function majorUnits<T extends Record<string, unknown>>(rows: readonly T[], fields: readonly (keyof T & string)[]): T[] {
  return rows.map(r => {
    const out: Record<string, unknown> = { ...r };
    for (const f of fields) out[f] = int(r[f] ?? 0, f) / 100;
    return out as T;
  });
}
