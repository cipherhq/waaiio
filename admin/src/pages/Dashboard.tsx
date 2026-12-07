/**
 * Admin Dashboard (requirements r5, PR-2a-2; Owner mockup v2).
 *
 * Reads only GET /api/admin/dashboard-summary (S10). The server decides what
 * each role gets: a part or widget a role may not see is absent from the
 * answer, and this page shows only what it was given. Money is admin and
 * finance only (Owner Q4 A). Money is never added across currencies, never
 * shown as 0 when it failed to load, and every link shows only when the role
 * can open the page (canSeeTab).
 *
 * Refresh (F28): head counts, the action strip every 60 s; the row-reading
 * kept sections every 5 minutes; money on open, on "Refresh money" and every
 * 5 minutes; owed to shops now only on open and on "Refresh money".
 *
 * PR-2b adds the weekly revenue chart with currency buttons (F44), the weekly
 * payments chart (F18), Top shops (F45, admin and finance) and Latest
 * payments (F46, every role, on the 60 s cadence). The charts are plain SVG:
 * lazily loaded recharts measured 106.07 kB gzip, over CTO C4's 100 kB limit,
 * so C4's fallback applies (S9). Each chart has a text summary.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { RefreshCw } from 'lucide-react';
import { adminApiGet } from '@/lib/adminApi';
import { fmtCurrency } from '@/lib/formatters';
import { NAV_AREAS, canSeeTab } from '@/lib/navMap';
import { useAdminSession } from '@/components/AdminLayout';
import type { AdminRole } from '@/lib/adminAuth';
import { SortableTh } from '@/components/SortableTh';
import { useTableSort } from '@/lib/tableSort';
import { plainStatus } from '@/lib/plainStatus';
import { requestOpen } from '@/lib/searchHandoff';
import WeeklyChart, { weekLabel } from '@/components/DashboardWeeklyChart';

// ── Periods and wording ──────────────────────────────────────────────────

export const PERIODS = [
  { key: 'today', label: 'Today' },
  { key: 'last_7_days', label: 'Last 7 days' },
  { key: 'this_month', label: 'This month' },
  { key: 'last_month', label: 'Last month' },
  { key: 'this_year', label: 'This year' },
  { key: 'all_time', label: 'All time' },
] as const;
export type Period = (typeof PERIODS)[number]['key'];

/** Words for "in this period", the period it is compared with, and "new …" (F38). */
const PERIOD_WORDS: Record<Period, { in: string; vs: string; as: string; fresh: string }> = {
  today: { in: 'today', vs: 'vs yesterday', as: 'as yesterday', fresh: 'new today' },
  last_7_days: { in: 'in the last 7 days', vs: 'vs previous 7 days', as: 'as the previous 7 days', fresh: 'new this week' },
  this_month: { in: 'this month', vs: 'vs last month', as: 'as last month', fresh: 'new this month' },
  last_month: { in: 'last month', vs: 'vs the month before', as: 'as the month before', fresh: 'new last month' },
  this_year: { in: 'this year', vs: 'vs last year', as: 'as last year', fresh: 'new this year' },
  all_time: { in: 'all time', vs: '', as: '', fresh: '' },
};

export type Trend =
  | { direction: 'up' | 'down'; percent: number; capped: boolean }
  | { direction: 'about_same' | 'same' | 'new' | 'none' };

/** The trend in words, or '' for none (F38). The arrow and words are always there, so colour is never the only signal. */
export function trendText(trend: Trend | null | undefined, period: Period): string {
  if (!trend) return '';
  const w = PERIOD_WORDS[period];
  switch (trend.direction) {
    case 'up': return `▲ ${trend.capped ? '999%+' : `${trend.percent}%`} ${w.vs}`;
    case 'down': return `▼ ${trend.capped ? '999%+' : `${trend.percent}%`} ${w.vs}`;
    case 'about_same': return `about the same ${w.as}`;
    case 'same': return `= same ${w.as}`;
    case 'new': return w.fresh;
    default: return '';
  }
}

/** Greeting on the viewer's clock (F40): 05:00–11:59 morning, 12:00–17:59 afternoon, otherwise evening. */
export function greetingFor(ms: number, tz: string): string {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 18) return 'Good afternoon';
  return 'Good evening';
}

const clockTime = (ms: number, tz: string) =>
  new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });

/** One money format for the whole page (F30): CAD prints as "CA$". */
const money = (amount: number, currency: string) => fmtCurrency(amount, currency, { distinctSymbol: true });
/** An amount whose currency was not recorded: a plain number, never a currency sign. */
const plain = (amount: number) => amount.toLocaleString('en-GB', { minimumFractionDigits: amount % 1 ? 2 : 0, maximumFractionDigits: 2 });
const amountIn = (amount: number, currency: string | null) => (currency ? money(amount, currency) : plain(amount));

/** Whether this role can open the page at this address (display only; the page and server still decide). */
function canOpen(path: string, role: AdminRole): boolean {
  for (const area of NAV_AREAS) for (const tab of area.tabs) if (tab.path === path) return canSeeTab(tab, role);
  return false;
}

const browserTimeZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
};

// ── Response shapes (app/api/admin/dashboard-summary/route.ts) ───────────

type Counted = { count: number; previous: number | null; trend: Trend };
type CountsBody = {
  shops: { total: number; live: number; suspended: number; new: Counted; active_in_period: Counted | { error: 'too_large' } };
  bookings: Counted;
  orders: Counted;
  customers?: { basis: 'records' | 'unique_phone'; total: number; new: Counted };
  tickets_open: number;
  booking_channels: { whatsapp: number; web: number };
  alerts_recent: Array<{ id: string; severity: string | null; title: string | null; business_name: string | null; created_at: string }>;
  bot_sessions_active?: number;
  users?: { total: number; new: Counted };
};
type ActionBody = { items: Record<string, number | { count: number; capped: boolean }> };
type MoneyLine = {
  currency: string | null; total: number; fees: number; plans: number; messaging: number | null;
  reseller_share: number; reseller_share_basis: 'recorded_before_refunds' | 'scaled'; customer_payments: number;
  trend: { total: Trend } | null;
};
type PerCurrency = Array<{ currency: string | null; count: number; amount: number }>;
type WeekMoney = { week: string; total: number; fees: number; plans: number; customer_payments: number };
type TopShop = { business_id: string; name: string; revenue: number; fees: number; plans: number; customer_payments: number };
type MoneyBody = {
  currencies: MoneyLine[]; other_currencies: MoneyLine[]; not_recorded: MoneyLine | null;
  payouts_waiting: { pending: PerCurrency; held: number; flagged: number };
  refunds_waiting: { count: number; by_currency: PerCurrency };
  weekly?: { weeks: string[]; series: Record<string, WeekMoney[]>; payment_counts?: Array<{ week: string; success: number; failed: number }> };
  top_shops?: Record<string, TopShop[]>;
};
type LatestPayment = { id: string; created_at: string; status: string | null; amount: number | string | null; refund_amount: number | string | null; currency: string | null; business_id: string | null; business_name: string | null };
type LatestBody = { data: LatestPayment[]; more: boolean };
type OwedBody = { currencies: Record<string, { owed_now: number; owed_by_shops: number; shops: number }>; refused_count: number };
/** A kept section over the server's size cap (F27); the other sections still show. */
type TooLarge = { error: 'too_large' };
type KeptBody = {
  by_category?: Array<{ category: string; shops: number; bookings: number; payments?: Array<{ currency: string | null; amount: number }> }> | TooLarge;
  feature_adoption?: Array<{ capability: string; count: number }> | TooLarge;
  capability_overrides?: { shops: number } | TooLarge;
  ai_intent?: { total: number; llm_used: number; average_confidence: number | null | TooLarge };
};
const TOO_LARGE_TEXT = 'Too much to add up here — see Finance';
const isTooLarge = (v: unknown): v is TooLarge => !!v && typeof v === 'object' && (v as TooLarge).error === 'too_large';
const listOf = <T,>(v: T[] | TooLarge | undefined): T[] => (Array.isArray(v) ? v : []);

// ── Loading one part ─────────────────────────────────────────────────────

type PartState<T> = { data: T | null; at: number | null; error: boolean; loading: boolean };
const ERROR_TEXT = "Couldn't load this. Try again.";

/**
 * One part of the summary. Keeps the last good figures when a reload fails or
 * while a new period loads (F15, F28); answers that arrive late for an older
 * request are dropped.
 */
function usePart<T>(part: string, period: Period, tz: string, enabled: boolean) {
  const [state, setState] = useState<PartState<T>>({ data: null, at: null, error: false, loading: enabled });
  const seq = useRef(0);
  const load = useCallback(async (refresh = false) => {
    if (!enabled) return;
    const id = ++seq.current;
    setState(s => ({ ...s, loading: true }));
    try {
      const res = await adminApiGet(`/api/admin/dashboard-summary?part=${part}&period=${period}&tz=${encodeURIComponent(tz)}${refresh ? '&refresh=1' : ''}`);
      const body = await res.json().catch(() => null);
      if (id !== seq.current) return;
      if (!res.ok || !body || typeof body !== 'object') throw new Error('unread');
      const at = Date.parse(body.updated_at);
      setState({ data: body as T, at: Number.isFinite(at) ? at : Date.now(), error: false, loading: false });
    } catch {
      if (id === seq.current) setState(s => ({ ...s, error: true, loading: false }));
    }
  }, [part, period, tz, enabled]);
  return { ...state, load };
}

// ── Page ─────────────────────────────────────────────────────────────────

const MINUTE = 60_000;

export default function Dashboard() {
  const session = useAdminSession();
  const role = session?.role ?? null;
  const tz = useMemo(browserTimeZone, []);
  const [period, setPeriod] = useState<Period>('this_month');
  const [now, setNow] = useState(() => Date.now());
  const moneyRole = role === 'admin' || role === 'finance';

  const counts = usePart<CountsBody>('counts', period, tz, !!role);
  const action = usePart<ActionBody>('action', period, tz, !!role);
  const kept = usePart<KeptBody>('kept', period, tz, !!role);
  const moneyPart = usePart<MoneyBody>('money', period, tz, moneyRole);
  const owed = usePart<OwedBody>('owed', period, tz, moneyRole);
  const latest = usePart<LatestBody>('latest', period, tz, !!role);
  const [chartCurrency, setChartCurrency] = useChartCurrency();

  // Head counts and the action strip: on open, on a period change, then every 60 s.
  // Latest payments too: a bounded read (at most 5 pages of 50), on the 60 s cadence (F46).
  const loadCounts = counts.load, loadAction = action.load, loadKept = kept.load, loadMoney = moneyPart.load, loadOwed = owed.load;
  const loadLatest = latest.load;
  useEffect(() => {
    loadCounts(); loadAction(); loadLatest();
    const t = setInterval(() => { loadCounts(); loadAction(); loadLatest(); }, MINUTE);
    return () => clearInterval(t);
  }, [loadCounts, loadAction, loadLatest]);
  // Row-reading kept sections and money: on open, on a period change, then every 5 minutes.
  useEffect(() => {
    loadKept(); loadMoney();
    const t = setInterval(() => { loadKept(); loadMoney(); }, 5 * MINUTE);
    return () => clearInterval(t);
  }, [loadKept, loadMoney]);
  // Owed to shops now: on open and on "Refresh money" only, never on a timer (F20a).
  const owedLoaded = useRef(false);
  useEffect(() => {
    if (owedLoaded.current || !moneyRole) return;
    owedLoaded.current = true;
    loadOwed();
  }, [loadOwed, moneyRole]);
  // The "Updated N min ago" words count up.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  if (!role) return null;
  const words = PERIOD_WORDS[period];
  const periodLabel = PERIODS.find(p => p.key === period)!.label;
  // F41: "Updated" refers to the newest block this role can see: money for admin and finance, else the counts.
  const header = moneyRole ? moneyPart : counts;

  return (
    <div className="space-y-8">
      {/* F40 header */}
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between" data-testid="dashboard-header">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{greetingFor(now, tz)}</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{periodLabel} · times in {tz}</p>
          <p className="mt-0.5 text-xs text-gray-400" data-testid="updated-line">{updatedWords(header, now, tz)}</p>
        </div>
        {moneyRole && (
          <button
            type="button"
            onClick={() => { loadMoney(true); loadOwed(true); }}
            className="inline-flex items-center gap-2 self-start rounded-lg border border-[#6C2BD9]/30 px-3 py-2 text-sm font-medium text-[#6C2BD9] hover:bg-[#6C2BD9]/5 dark:text-purple-300"
          >
            <RefreshCw className={`h-4 w-4 ${moneyPart.loading || owed.loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh money
          </button>
        )}
      </header>

      {/* F13 period control */}
      <div role="group" aria-label="Period" className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
        {PERIODS.map(p => (
          <button
            key={p.key}
            type="button"
            aria-pressed={period === p.key}
            onClick={() => setPeriod(p.key)}
            className={`shrink-0 rounded-full px-3 py-1.5 text-sm font-medium transition ${period === p.key
              ? 'bg-[#6C2BD9] text-white'
              : 'border border-gray-200 bg-white text-gray-600 hover:border-[#6C2BD9]/40 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300'}`}
          >
            {p.label}
          </button>
        ))}
      </div>

      <ActionStrip state={action} role={role} />

      {moneyRole && <MoneySection state={moneyPart} period={period} tz={tz} role={role} />}

      {moneyRole && <ChartsSection state={moneyPart} currency={chartCurrency} onCurrency={setChartCurrency} />}

      <CountsSection state={counts} period={period} role={role} />

      {moneyRole && <WaitingSection money={moneyPart} owed={owed} role={role} tz={tz} />}

      <BottomRow money={moneyRole ? moneyPart : null} latest={latest} role={role} tz={tz} currency={chartCurrency} words={words.in} />

      <KeptSections counts={counts} kept={kept} role={role} words={words.in} />

      <QuickActions role={role} />
    </div>
  );
}

function updatedWords(s: PartState<unknown>, now: number, tz: string): string {
  if (s.at === null) return s.error ? ERROR_TEXT : s.loading ? 'Loading…' : '';
  if (s.error) return `Couldn't update — showing figures from ${clockTime(s.at, tz)}`;
  const minutes = Math.max(0, Math.floor((now - s.at) / MINUTE));
  if (minutes < 1) return 'Updated just now';
  if (minutes < 60) return `Updated ${minutes} min ago`;
  return `Updated at ${clockTime(s.at, tz)}`;
}

// ── Shared bits ──────────────────────────────────────────────────────────

function Card({ children, className = '', testId }: { children: ReactNode; className?: string; testId?: string }) {
  return (
    <div data-testid={testId} className={`rounded-2xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-700 dark:bg-gray-800 ${className}`}>
      {children}
    </div>
  );
}

function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{children}</h2>
      {aside}
    </div>
  );
}

/** F25/F26: a skeleton before the first answer; an error with Retry when there is nothing to show. */
function PartGate<T>({ state, retry, children, rows = 2 }: { state: PartState<T>; retry: () => void; children: (data: T) => ReactNode; rows?: number }) {
  if (state.data) return <>{children(state.data)}</>;
  if (state.error) {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
        <span>{ERROR_TEXT}</span>
        <button type="button" onClick={retry} className="rounded-lg border border-red-300 px-3 py-1 font-medium hover:bg-red-100 dark:hover:bg-red-900">Retry</button>
      </div>
    );
  }
  return (
    <div data-testid="skeleton" aria-busy="true" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {Array.from({ length: rows * 2 }, (_, i) => <div key={i} className="h-24 animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-800" />)}
    </div>
  );
}

/** "Loading…" while a new period loads over the last figures, or "Last updated" after a failed reload. */
function Freshness({ state, tz }: { state: PartState<unknown>; tz?: string }) {
  if (!state.data) return null;
  if (state.loading) return <span className="text-xs text-gray-400">Loading…</span>;
  if (state.error && state.at !== null) return <span className="text-xs text-amber-600">Last updated {clockTime(state.at, tz ?? 'UTC')}</span>;
  if (state.at !== null && tz) return <span className="text-xs text-gray-400">Updated {clockTime(state.at, tz)}</span>;
  return null;
}

function MaybeLink({ to, role, children, className = '' }: { to: string; role: AdminRole; children: ReactNode; className?: string }) {
  return canOpen(to, role)
    ? <Link to={to} className={`hover:underline ${className}`}>{children}</Link>
    : <span className={className}>{children}</span>;
}

// ── F37 / F22: Needs your action ─────────────────────────────────────────

const ACTION_ITEMS: Array<{ key: string; label: string; path: string; tone: 'red' | 'amber' }> = [
  { key: 'refunds_needing_approval', label: 'Refunds needing approval', path: '/payments', tone: 'red' },
  { key: 'held_payouts', label: 'Held payouts requiring review', path: '/payouts', tone: 'red' },
  { key: 'flagged_payouts', label: 'Flagged payouts', path: '/payouts', tone: 'red' },
  { key: 'failed_payments_today', label: 'Failed payments today', path: '/payments', tone: 'red' },
  { key: 'shops_waiting_approval', label: 'Shops waiting for approval', path: '/businesses', tone: 'amber' },
  { key: 'pending_verification_documents', label: 'Pending verification reviews', path: '/verification', tone: 'amber' },
  { key: 'unverified_live_shops', label: 'Unverified live shops', path: '/businesses', tone: 'amber' },
];

function ActionStrip({ state, role }: { state: ReturnType<typeof usePart<ActionBody>>; role: AdminRole }) {
  return (
    <section aria-labelledby="needs-action">
      <SectionTitle aside={<Freshness state={state} />}><span id="needs-action">Needs your action</span></SectionTitle>
      <PartGate state={state} retry={() => state.load()} rows={1}>
        {data => {
          const shown = ACTION_ITEMS.flatMap(item => {
            const v = data.items?.[item.key];
            if (v === undefined || !canOpen(item.path, role)) return [];
            const count = typeof v === 'number' ? v : v.count;
            const capped = typeof v === 'object' && v.capped;
            return count > 0 || capped ? [{ ...item, text: capped ? '250+' : count.toLocaleString('en-GB') }] : [];
          });
          if (shown.length === 0) {
            return <Card><p className="text-sm text-gray-500 dark:text-gray-400">Nothing needs your action</p></Card>;
          }
          return (
            <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" data-testid="action-strip">
              {shown.map(item => (
                <li key={item.key}>
                  <Link
                    to={item.path}
                    className={`flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-sm font-medium transition hover:shadow-sm ${item.tone === 'red'
                      ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200'
                      : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200'}`}
                  >
                    <span>{item.label}</span>
                    <span className="rounded-full bg-white/70 px-2.5 py-0.5 text-xs font-bold dark:bg-black/20">{item.text}</span>
                  </Link>
                </li>
              ))}
            </ul>
          );
        }}
      </PartGate>
    </section>
  );
}

// ── F16, F16a, F16b, F42, F43: money ─────────────────────────────────────

function MoneySection({ state, period, tz, role }: { state: ReturnType<typeof usePart<MoneyBody>>; period: Period; tz: string; role: AdminRole }) {
  return (
    <section aria-labelledby="waaiio-revenue">
      <SectionTitle aside={<Freshness state={state} tz={tz} />}><span id="waaiio-revenue">Waaiio revenue</span></SectionTitle>
      <PartGate state={state} retry={() => state.load()}>
        {data => (
          <>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {data.currencies.map(line => <CurrencyCard key={line.currency} line={line} period={period} />)}
            </div>
            {(data.other_currencies.length > 0 || data.not_recorded) && (
              <Card className="mt-4" testId="other-currencies">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Other currencies</h3>
                  {canOpen('/payments', role) && <Link to="/payments" className="text-xs text-[#6C2BD9] hover:underline">See payments</Link>}
                </div>
                <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-700">
                  {data.other_currencies.map(line => (
                    <li key={line.currency} className="py-2" data-testid={`other-${line.currency}`}>
                      <p className="text-sm font-medium text-gray-900 dark:text-white">{line.currency} {money(line.total, line.currency as string)}</p>
                      <Breakdown line={line} />
                    </li>
                  ))}
                  {data.not_recorded && (
                    <li className="py-2" data-testid="other-not-recorded">
                      <p className="text-sm font-medium text-gray-900 dark:text-white">Currency not recorded {plain(data.not_recorded.total)}</p>
                      <Breakdown line={data.not_recorded} />
                    </li>
                  )}
                </ul>
                <p className="mt-2 text-xs text-gray-400">No chart for these.</p>
              </Card>
            )}
            <p className="mt-3 text-xs text-gray-500 dark:text-gray-400" data-testid="refund-note">
              Fees are counted in the month the payment was confirmed. A later refund lowers that month&apos;s figure.
            </p>
          </>
        )}
      </PartGate>
    </section>
  );
}

function CurrencyCard({ line, period }: { line: MoneyLine; period: Period }) {
  const currency = line.currency as string;
  const trend = trendText(line.trend?.total, period);
  const nothing = line.total === 0 && line.customer_payments === 0;
  return (
    <Card testId={`currency-card-${currency}`} className="border-t-4 border-t-[#6C2BD9]">
      <h3 className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">Waaiio revenue — {currency}</h3>
      <p className="mt-2 text-2xl font-bold text-gray-900 dark:text-white">{money(line.total, currency)}</p>
      {trend && <p className={`mt-0.5 text-xs font-medium ${trendTone(line.trend?.total)}`}>{trend}</p>}
      <Breakdown line={line} />
      <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
        {nothing ? `No payments ${PERIOD_WORDS[period].in}` : `Customer payments ${money(line.customer_payments, currency)}`}
      </p>
    </Card>
  );
}

const trendTone = (t: Trend | undefined) =>
  t?.direction === 'up' || t?.direction === 'new' ? 'text-green-700 dark:text-green-400'
    : t?.direction === 'down' ? 'text-red-700 dark:text-red-400' : 'text-gray-500';

/** F42: fees · plans · messaging · reseller share. The reseller share is part of the fees, never subtracted. */
function Breakdown({ line }: { line: MoneyLine }) {
  const fmt = (v: number) => amountIn(v, line.currency);
  const share = line.reseller_share_basis === 'scaled' ? 'Reseller share' : 'Recorded reseller share (before refunds)';
  return (
    <div className="mt-2 text-xs text-gray-600 dark:text-gray-300" data-testid="breakdown">
      <p>
        Fees {fmt(line.fees)} · Plans {fmt(line.plans)} · {line.messaging === null ? 'Messaging: not checked yet' : `Messaging ${fmt(line.messaging)}`}
      </p>
      <p>{share} {fmt(line.reseller_share)}</p>
      {line.messaging === null && <p className="text-[11px] text-gray-400">Total is fees and plans</p>}
    </div>
  );
}

// ── F44, F18: weekly charts (admin and finance) ──────────────────────────

/** The currencies with a chart button (F44): the fixed list; "Other currencies" has none. */
export const CHART_CURRENCIES = ['NGN', 'USD', 'GBP', 'CAD'] as const;
type ChartCurrency = (typeof CHART_CURRENCIES)[number];
export const CHART_CURRENCY_KEY = 'waaiio.admin.dashboard.chartCurrency';

/** The chart's currency, NGN first, remembered on this computer (F44). */
function useChartCurrency(): [ChartCurrency, (c: ChartCurrency) => void] {
  const [currency, setCurrency] = useState<ChartCurrency>(() => {
    try {
      const saved = window.localStorage.getItem(CHART_CURRENCY_KEY);
      return (CHART_CURRENCIES as readonly string[]).includes(saved ?? '') ? saved as ChartCurrency : 'NGN';
    } catch { return 'NGN'; }
  });
  const choose = useCallback((c: ChartCurrency) => {
    setCurrency(c);
    try { window.localStorage.setItem(CHART_CURRENCY_KEY, c); } catch { /* private mode: the choice lasts this visit */ }
  }, []);
  return [currency, choose];
}

/** "last 12 weeks" … "last 53 weeks" (This year and All time always show 53, F44). */
const weeksWords = (n: number) => `last ${n} ${n === 1 ? 'week' : 'weeks'}`;

/** Text summary of the revenue chart, for screen readers and as the chart's caption. */
export function revenueSummary(points: Array<{ week: string; total: number }>, currency: string): string {
  const range = weeksWords(points.length);
  const cents = points.reduce((n, p) => n + Math.round(p.total * 100), 0);
  if (cents === 0) return `No Waaiio revenue in ${currency} in the ${range}.`;
  const best = points.reduce((a, b) => (b.total > a.total ? b : a));
  const empty = points.filter(p => p.total === 0).length;
  return `Waaiio revenue in ${currency}, ${range}: ${money(cents / 100, currency)} in all. `
    + `Best week: ${weekLabel(best.week)}, ${money(best.total, currency)}. `
    + `${empty === 0 ? 'No week without revenue' : `${empty} ${empty === 1 ? 'week' : 'weeks'} with none`}.`;
}

/** Text summary of the payments chart (F18): a count, all currencies together. */
export function paymentsSummary(points: Array<{ week: string; success: number; failed: number }>): string {
  const range = weeksWords(points.length);
  const ok = points.reduce((n, p) => n + p.success, 0), failed = points.reduce((n, p) => n + p.failed, 0);
  const last = points[points.length - 1];
  const n = (v: number) => v.toLocaleString('en-GB');
  return `Payments in every currency, ${range}: ${n(ok)} successful and ${n(failed)} failed.`
    + (last ? ` This week: ${n(last.success)} successful and ${n(last.failed)} failed.` : '');
}

function ChartsSection({ state, currency, onCurrency }: { state: ReturnType<typeof usePart<MoneyBody>>; currency: ChartCurrency; onCurrency: (c: ChartCurrency) => void }) {
  return (
    <section aria-labelledby="weekly-charts">
      <SectionTitle><span id="weekly-charts">Weekly revenue</span></SectionTitle>
      <PartGate state={state} retry={() => state.load()} rows={1}>
        {data => {
          const weekly = data.weekly;
          if (!weekly) return <Card><p className="text-sm text-gray-500">{ERROR_TEXT}</p></Card>;
          const points = weekly.series[currency] ?? weekly.weeks.map(week => ({ week, total: 0, fees: 0, plans: 0, customer_payments: 0 }));
          const counts = weekly.payment_counts;
          return (
            <div className="grid gap-4 lg:grid-cols-3">
              <Card testId="weekly-revenue" className="lg:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Waaiio revenue per week — {currency}</h3>
                    <p className="text-xs text-gray-500 dark:text-gray-400">Fees and plans · {weeksWords(weekly.weeks.length)} · weeks start Monday</p>
                  </div>
                  <div role="group" aria-label="Chart currency" className="flex gap-1">
                    {CHART_CURRENCIES.map(c => (
                      <button key={c} type="button" aria-pressed={currency === c} onClick={() => onCurrency(c)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${currency === c
                          ? 'bg-[#6C2BD9] text-white'
                          : 'border border-gray-200 text-gray-600 hover:border-[#6C2BD9]/40 dark:border-gray-700 dark:text-gray-300'}`}>
                        {c}
                      </button>
                    ))}
                  </div>
                </div>
                <p className="sr-only" id="weekly-revenue-summary" data-testid="weekly-revenue-summary">{revenueSummary(points, currency)}</p>
                <div className="mt-3">
                  <WeeklyChart kind="revenue" points={points} label={`Waaiio revenue per week in ${currency}`} describedBy="weekly-revenue-summary"
                    format={v => money(v, currency)} axisFormat={v => fmtCurrency(v, currency, { distinctSymbol: true, compact: true })} />
                </div>
              </Card>
              <Card testId="weekly-payments">
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Payments per week</h3>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  <span className="mr-1 inline-block h-2 w-2 rounded-sm bg-[#25D366]" aria-hidden="true" />Successful
                  <span className="ml-3 mr-1 inline-block h-2 w-2 rounded-sm bg-red-600" aria-hidden="true" />Failed
                  <span> · all currencies · {weeksWords(weekly.weeks.length)}</span>
                </p>
                {counts ? (
                  <>
                    <p className="sr-only" id="weekly-payments-summary" data-testid="weekly-payments-summary">{paymentsSummary(counts)}</p>
                    <div className="mt-3"><WeeklyChart kind="payments" points={counts} label="Successful and failed payments per week" describedBy="weekly-payments-summary" /></div>
                  </>
                ) : <p className="mt-3 text-sm text-gray-500">{ERROR_TEXT}</p>}
              </Card>
            </div>
          );
        }}
      </PartGate>
    </section>
  );
}

// ── F45, F46, F47: bottom row ────────────────────────────────────────────

const shortTime = (iso: string, tz: string) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz });
};
/** A payment's own currency for display: a valid three-letter code, else a plain number (S4). */
const paymentCurrency = (c: unknown) => {
  const code = typeof c === 'string' ? c.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(code) ? code : null;
};

function BottomRow({ money: m, latest, role, tz, currency, words }: {
  money: ReturnType<typeof usePart<MoneyBody>> | null; latest: ReturnType<typeof usePart<LatestBody>>;
  role: AdminRole; tz: string; currency: ChartCurrency; words: string;
}) {
  // F47: support and operations see Latest payments only, full width.
  return (
    <div className={`grid gap-4 ${m ? 'lg:grid-cols-2' : ''}`} data-testid="bottom-row">
      {m && <TopShops state={m} role={role} currency={currency} words={words} />}
      <LatestPayments state={latest} role={role} tz={tz} />
    </div>
  );
}

function TopShops({ state, role, currency, words }: { state: ReturnType<typeof usePart<MoneyBody>>; role: AdminRole; currency: ChartCurrency; words: string }) {
  const linked = canOpen('/businesses', role);
  return (
    <section aria-labelledby="top-shops">
      <Card testId="top-shops" className="h-full">
        <h2 id="top-shops" className="text-lg font-semibold text-gray-900 dark:text-white">Top shops — {words}</h2>
        <p className="text-xs text-gray-500 dark:text-gray-400">Waaiio revenue in {currency} (fees and plans); change the currency on the chart</p>
        <PartGate state={state} retry={() => state.load()} rows={1}>
          {data => {
            const shops = data.top_shops?.[currency] ?? [];
            if (shops.length === 0) return <p className="mt-3 text-sm text-gray-500">No revenue in {currency} {words}</p>;
            return (
              <ol className="mt-3 divide-y divide-gray-100 dark:divide-gray-700">
                {shops.map((s, i) => (
                  <li key={s.business_id} className="flex items-center justify-between gap-3 py-2" data-testid="top-shop">
                    <span className="min-w-0">
                      <span className="mr-2 text-xs text-gray-400">{i + 1}</span>
                      {linked
                        ? <Link to="/businesses" onClick={() => requestOpen({ page: 'businesses', id: s.business_id })} className="font-medium text-gray-900 hover:underline dark:text-white">{s.name}</Link>
                        : <span className="font-medium text-gray-900 dark:text-white">{s.name}</span>}
                      <span className="block text-xs text-gray-500">Customer payments {money(s.customer_payments, currency)}</span>
                    </span>
                    <span className="shrink-0 font-semibold text-gray-900 dark:text-white">{money(s.revenue, currency)}</span>
                  </li>
                ))}
              </ol>
            );
          }}
        </PartGate>
      </Card>
    </section>
  );
}

function LatestPayments({ state, role, tz }: { state: ReturnType<typeof usePart<LatestBody>>; role: AdminRole; tz: string }) {
  const canPayments = canOpen('/payments', role);
  return (
    <section aria-labelledby="latest-payments">
      <Card testId="latest-payments" className="h-full">
        <div className="flex items-center justify-between gap-2">
          <h2 id="latest-payments" className="text-lg font-semibold text-gray-900 dark:text-white">Latest payments</h2>
          <Freshness state={state} />
        </div>
        <PartGate state={state} retry={() => state.load()} rows={1}>
          {data => (
            <>
              {data.data.length === 0
                ? <p className="mt-3 text-sm text-gray-500">No recent payments to show</p>
                : (
                  <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-700">
                    {data.data.map(p => {
                      const cur = paymentCurrency(p.currency);
                      const row = (
                        <>
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-gray-900 dark:text-white">{p.business_name || 'Unknown'}</span>
                            <span className="block text-xs text-gray-500">{shortTime(p.created_at, tz)} · {plainStatus('payment', p.status)}</span>
                          </span>
                          <span className="shrink-0 font-semibold text-gray-900 dark:text-white">{amountIn(Number(p.amount ?? 0), cur)}</span>
                        </>
                      );
                      return (
                        <li key={p.id} data-testid="latest-payment">
                          {canPayments
                            ? <Link to="/payments" onClick={() => requestOpen({ page: 'payments', id: p.id })} className="flex items-center justify-between gap-3 py-2 text-sm hover:bg-gray-50 dark:hover:bg-gray-700/40">{row}</Link>
                            : <div className="flex items-center justify-between gap-3 py-2 text-sm">{row}</div>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              {canPayments && <Link to="/payments" className="mt-3 inline-block text-sm font-medium text-[#6C2BD9] hover:underline">See all payments</Link>}
            </>
          )}
        </PartGate>
      </Card>
    </section>
  );
}

// ── F19: key counts ──────────────────────────────────────────────────────

function CountsSection({ state, period, role }: { state: ReturnType<typeof usePart<CountsBody>>; period: Period; role: AdminRole }) {
  const words = PERIOD_WORDS[period].in;
  return (
    <section aria-labelledby="key-counts">
      <SectionTitle aside={<Freshness state={state} />}><span id="key-counts">Key counts</span></SectionTitle>
      <PartGate state={state} retry={() => state.load()}>
        {data => {
          const active = data.shops.active_in_period;
          return (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat testId="count-shops" label="Shops" to="/businesses" role={role} value={data.shops.total}
                sub={`${data.shops.live.toLocaleString('en-GB')} live · ${data.shops.suspended.toLocaleString('en-GB')} suspended`} />
              {'error' in active
                ? <Stat testId="count-active" label={`Active shops ${words}`} role={role} value={null} sub="Too much to add up here" />
                : <Stat testId="count-active" label={`Active shops ${words}`} role={role} value={active.count} trend={trendText(active.trend, period)} />}
              <Stat testId="count-new-shops" label={`New shops ${words}`} to="/businesses" role={role} value={data.shops.new.count} trend={trendText(data.shops.new.trend, period)} />
              {data.customers && (
                <Stat testId="count-customers" label={data.customers.basis === 'records' ? 'Customer records' : 'Customers'} to="/customers" role={role}
                  value={data.customers.total}
                  sub={`${data.customers.new.count.toLocaleString('en-GB')} new ${words}`} trend={trendText(data.customers.new.trend, period)} />
              )}
              <Stat testId="count-bookings" label={`Bookings ${words}`} to="/bookings" role={role} value={data.bookings.count} trend={trendText(data.bookings.trend, period)} />
              <Stat testId="count-orders" label={`Orders ${words}`} to="/orders" role={role} value={data.orders.count} trend={trendText(data.orders.trend, period)} />
            </div>
          );
        }}
      </PartGate>
    </section>
  );
}

function Stat({ label, value, sub, trend, to, role, testId }: { label: string; value: number | null; sub?: string; trend?: string; to?: string; role: AdminRole; testId?: string }) {
  return (
    <Card testId={testId}>
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {to ? <MaybeLink to={to} role={role}>{label}</MaybeLink> : label}
      </p>
      {value !== null && <p className="mt-2 text-2xl font-bold text-gray-900 dark:text-white">{value.toLocaleString('en-GB')}</p>}
      {trend && <p className="mt-0.5 text-xs font-medium text-gray-500 dark:text-gray-400">{trend}</p>}
      {sub && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{sub}</p>}
    </Card>
  );
}

// ── F20, F21: payouts and refunds waiting (admin and finance) ────────────

function WaitingSection({ money: m, owed, role, tz }: { money: ReturnType<typeof usePart<MoneyBody>>; owed: ReturnType<typeof usePart<OwedBody>>; role: AdminRole; tz: string }) {
  return (
    <section aria-labelledby="waiting">
      <SectionTitle><span id="waiting">Payouts and refunds waiting</span></SectionTitle>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card testId="owed-now">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Owed to shops now</h3>
            <Freshness state={owed} tz={tz} />
          </div>
          <PartGate state={owed} retry={() => owed.load()} rows={1}>
            {data => {
              const lines = Object.entries(data.currencies).sort(([a], [b]) => a.localeCompare(b));
              return (
                <div className="mt-2 space-y-1 text-sm">
                  {lines.length === 0 && <p className="text-gray-500">Nothing owed to shops</p>}
                  {lines.map(([cur, v]) => (
                    <p key={cur} className="flex justify-between gap-2"><span className="text-gray-500">{cur}</span><span className="font-semibold text-gray-900 dark:text-white">{money(v.owed_now, cur)}</span></p>
                  ))}
                  {data.refused_count > 0 && (
                    <p className="pt-1 text-xs text-amber-700 dark:text-amber-400">
                      {data.refused_count === 1 ? '1 shop' : `${data.refused_count} shops`} could not be worked out
                      {canOpen('/payouts', role) && <> — <Link to="/payouts" className="underline">see Payouts</Link></>}
                    </p>
                  )}
                </div>
              );
            }}
          </PartGate>
        </Card>
        <PartGate state={m} retry={() => m.load()} rows={1}>
          {data => (
            <>
              <Card testId="payouts-waiting">
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                  <MaybeLink to="/payouts" role={role}>Payout records waiting for approval</MaybeLink>
                </h3>
                <PerCurrencyList lines={data.payouts_waiting.pending} empty="None waiting" />
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Held {data.payouts_waiting.held.toLocaleString('en-GB')} · Flagged {data.payouts_waiting.flagged.toLocaleString('en-GB')}
                </p>
              </Card>
              <Card testId="refunds-waiting">
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                  <MaybeLink to="/payments" role={role}>Refunds waiting for approval</MaybeLink>
                </h3>
                <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-white">{data.refunds_waiting.count.toLocaleString('en-GB')}</p>
                <PerCurrencyList lines={data.refunds_waiting.by_currency} empty="" />
              </Card>
            </>
          )}
        </PartGate>
      </div>
    </section>
  );
}

function PerCurrencyList({ lines, empty }: { lines: PerCurrency; empty: string }) {
  if (lines.length === 0) return empty ? <p className="mt-2 text-sm text-gray-500">{empty}</p> : null;
  return (
    <ul className="mt-2 space-y-1 text-sm">
      {lines.map(l => (
        <li key={l.currency ?? 'none'} className="flex justify-between gap-2">
          <span className="text-gray-500">{l.currency ?? 'Currency not recorded'} · {l.count.toLocaleString('en-GB')}</span>
          <span className="font-semibold text-gray-900 dark:text-white">{amountIn(l.amount, l.currency)}</span>
        </li>
      ))}
    </ul>
  );
}

// ── F23: kept sections ───────────────────────────────────────────────────

function KeptSections({ counts, kept, role, words }: { counts: ReturnType<typeof usePart<CountsBody>>; kept: ReturnType<typeof usePart<KeptBody>>; role: AdminRole; words: string }) {
  const c = counts.data;
  const k = kept.data;
  const categories = useMemo(() => listOf(k?.by_category), [k]);
  const adoption = k?.feature_adoption;
  const overrides = k?.capability_overrides;
  const average = k?.ai_intent?.average_confidence;
  const sort = useTableSort(categories, {
    category: cat => cat.category.replace(/_/g, ' '),
    accounts: cat => cat.shops,
    bookings: cat => cat.bookings,
  });
  const withMoney = categories.some(cat => cat.payments !== undefined);
  return (
    <section aria-labelledby="platform" className="space-y-4">
      <SectionTitle><span id="platform">Platform</span></SectionTitle>
      {c && (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Stat testId="kept-tickets" label="Open Tickets" to="/support" role={role} value={c.tickets_open} />
          {c.bot_sessions_active !== undefined && <Stat testId="kept-bot-sessions" label="Active Bot Sessions" to="/bot-management" role={role} value={c.bot_sessions_active} />}
          {c.users && <Stat testId="kept-users" label="Total Users" to="/users" role={role} value={c.users.total} sub={`${c.users.new.count.toLocaleString('en-GB')} new ${words}`} />}
          {overrides && (isTooLarge(overrides)
            ? <Stat testId="kept-overrides" label="Capability Overrides" role={role} value={null} sub={TOO_LARGE_TEXT} />
            : <Stat testId="kept-overrides" label="Capability Overrides" role={role} value={overrides.shops} sub="accounts" />)}
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-3">
        {c && (
          <Card testId="kept-channels">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Booking Channels</h3>
            <p className="mt-0.5 text-xs text-gray-500">Bookings {words}</p>
            <p className="mt-2 text-sm">WhatsApp <strong>{c.booking_channels.whatsapp.toLocaleString('en-GB')}</strong> · Web <strong>{c.booking_channels.web.toLocaleString('en-GB')}</strong></p>
          </Card>
        )}
        {k?.ai_intent && (
          <Card testId="kept-ai">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">LLM Intent Detection</h3>
            <p className="mt-0.5 text-xs text-gray-500">Classifications {words}</p>
            <p className="mt-2 text-2xl font-bold text-gray-900 dark:text-white">{k.ai_intent.total.toLocaleString('en-GB')}</p>
            <p className="text-xs text-gray-500">
              {k.ai_intent.llm_used.toLocaleString('en-GB')} used LLM · {(k.ai_intent.total - k.ai_intent.llm_used).toLocaleString('en-GB')} regex only
              {typeof average === 'number' && ` · avg confidence ${Math.round(average * 100)}%`}
            </p>
          </Card>
        )}
        {c && (
          <Card testId="kept-alerts">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Recent Alerts</h3>
              {canOpen('/alerts', role) && <Link to="/alerts" className="text-xs text-[#6C2BD9] hover:underline">View all</Link>}
            </div>
            <ul className="mt-2 space-y-1.5 text-xs">
              {c.alerts_recent.length === 0 && <li className="text-gray-400">No recent alerts</li>}
              {c.alerts_recent.map(a => (
                <li key={a.id} className="flex items-center gap-2">
                  <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${a.severity === 'critical' ? 'bg-red-500' : a.severity === 'warning' ? 'bg-yellow-500' : 'bg-blue-500'}`} />
                  <span className="truncate text-gray-700 dark:text-gray-200">{a.title}</span>
                  <span className="ml-auto shrink-0 text-gray-400">{a.business_name ?? ''}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {adoption && (
          <Card testId="kept-adoption">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Feature Adoption</h3>
            <p className="mt-0.5 text-xs text-gray-500">Which capabilities accounts enable</p>
            <ul className="mt-3 space-y-2">
              {isTooLarge(adoption) && <li className="text-xs text-gray-500">{TOO_LARGE_TEXT}</li>}
              {listOf(adoption).length === 0 && !isTooLarge(adoption) && <li className="text-xs text-gray-400">No data yet</li>}
              {listOf(adoption).slice(0, 10).map(f => (
                <li key={f.capability} className="flex items-center gap-2">
                  <span className="w-28 truncate text-xs capitalize text-gray-600 dark:text-gray-300">{f.capability.replace(/_/g, ' ')}</span>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                    <span className="block h-2 rounded-full bg-[#6C2BD9]" style={{ width: `${Math.round((f.count / (listOf(adoption)[0]?.count || 1)) * 100)}%` }} />
                  </span>
                  <span className="w-8 text-right text-xs font-medium text-gray-700 dark:text-gray-200">{f.count}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
      {isTooLarge(k?.by_category) && <Card testId="kept-categories"><p className="text-sm text-gray-500">By Category: {TOO_LARGE_TEXT}</p></Card>}
      {!k && <PartGate state={kept} retry={() => kept.load()} rows={1}>{() => null}</PartGate>}
      {categories.length > 0 && (
        <Card testId="kept-categories" className="p-0">
          <div className="px-5 pt-5">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">By Category</h3>
            <p className="mt-0.5 text-xs text-gray-500">Live shops, bookings {words}{withMoney ? ` and customer payments ${words}, in each payment's own currency` : ''}</p>
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-y border-gray-100 bg-gray-50 dark:border-gray-700 dark:bg-gray-900">
                <tr>
                  <SortableTh {...sort.sortProps('category')} className="px-4 py-3 text-left font-medium text-gray-500">Category</SortableTh>
                  <SortableTh {...sort.sortProps('accounts')} className="px-4 py-3 text-right font-medium text-gray-500">Shops</SortableTh>
                  <SortableTh {...sort.sortProps('bookings')} className="px-4 py-3 text-right font-medium text-gray-500">Bookings</SortableTh>
                  {withMoney && <th className="px-4 py-3 text-right font-medium text-gray-500">Customer payments</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50 dark:divide-gray-700">
                {sort.sorted.map(cat => (
                  <tr key={cat.category}>
                    <td className="px-4 py-3 font-medium capitalize text-gray-900 dark:text-white">{cat.category.replace(/_/g, ' ')}</td>
                    <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-200">{cat.shops}</td>
                    <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-200">{cat.bookings}</td>
                    {withMoney && (
                      <td className="px-4 py-3 text-right font-medium text-gray-900 dark:text-white">
                        <CategoryPaymentValue amounts={cat.payments ?? []} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </section>
  );
}

/**
 * Per-currency amounts, never added together; nothing above 0 shows "—".
 * Accepts the old record shape (currency → amount) and the route's list.
 */
export function CategoryPaymentValue({ amounts }: { amounts: Record<string, number> | Array<{ currency: string | null; amount: number }> }) {
  const list = Array.isArray(amounts) ? amounts : Object.entries(amounts).map(([currency, amount]) => ({ currency, amount }));
  const positive = list.filter(l => l.amount > 0);
  return <>{positive.length > 0 ? positive.map(l => (l.currency ? money(l.amount, l.currency) : `Currency not recorded ${plain(l.amount)}`)).join(' · ') : '—'}</>;
}

// ── F23a: quick actions ──────────────────────────────────────────────────

const QUICK_ACTIONS = [
  { title: 'Approve Payouts', description: 'Review payouts waiting for approval', path: '/payouts' },
  { title: 'Verification Reviews', description: 'Review account verification requests', path: '/verification' },
  { title: 'Support Tickets', description: 'View and respond to open tickets', path: '/support' },
  { title: 'Manage Users', description: 'View and manage all platform users', path: '/users' },
  { title: 'View Financials', description: 'Revenue analytics and reporting', path: '/finance' },
  { title: 'Platform Settings', description: 'Configure platform-wide settings', path: '/platform-settings' },
];

function QuickActions({ role }: { role: AdminRole }) {
  const shown = QUICK_ACTIONS.filter(a => canOpen(a.path, role));
  if (shown.length === 0) return null;
  return (
    <section aria-labelledby="quick-actions">
      <SectionTitle><span id="quick-actions">Quick actions</span></SectionTitle>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map(a => (
          <Link key={a.path} to={a.path} className="rounded-2xl border border-gray-200 bg-white p-5 transition hover:border-[#6C2BD9]/40 hover:shadow-sm dark:border-gray-700 dark:bg-gray-800">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">{a.title}</p>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{a.description}</p>
          </Link>
        ))}
      </div>
    </section>
  );
}
