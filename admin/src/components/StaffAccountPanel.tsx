import { useEffect, useState } from 'react';
import { DetailRow } from '@/components/DetailModal';
import { adminApiGet } from '@/lib/adminApi';
import { fmtCurrency, fmtDateTime } from '@/lib/formatters';

/** The shop fields support and operations may see (F29; Owner D3 "Yes, as listed"). */
export interface StaffAccount {
  id: string;
  name: string;
  slug: string | null;
  bot_code: string | null;
  category: string;
  flow_type: string | null;
  country_code: string;
  subscription_tier: string;
  status: string;
  phone: string | null;
  email: string | null;
  verification_level: string;
  verification_status: string;
  created_at: string;
}

interface Totals { currency: string | null; collections: number; refunds: number; waaiio_fees: number; provider_fees: number }

const ADMINS_AND_FINANCE = [
  'Payout account', 'Bank account', 'Payout mode', 'Payment configuration',
  'Payout history', 'Paid and processing payouts', 'Owed now', 'Waiting in payouts', 'Custom fee',
];

/**
 * Read-only shop panel for support and operations (admin redesign F29). Shows
 * exactly the Owner-approved fields and the shop's totals per currency, read
 * through GET /api/admin/accounts?id=; payout, bank and fee settings say
 * "Admins and finance only". No actions, and no other reads.
 */
export function StaffAccountPanel({ account, accountType }: { account: StaffAccount; accountType: string }) {
  const [totals, setTotals] = useState<{ id: string; status: 'loading' | 'ready' | 'error'; lines: Totals[] }>({ id: account.id, status: 'loading', lines: [] });
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setTotals({ id: account.id, status: 'loading', lines: [] });
    void (async () => {
      try {
        const response = await adminApiGet(`/api/admin/accounts?id=${encodeURIComponent(account.id)}`);
        const body = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(body?.totals)) throw new Error('totals');
        if (active) setTotals({ id: account.id, status: 'ready', lines: body.totals as Totals[] });
      } catch {
        if (active) setTotals({ id: account.id, status: 'error', lines: [] });
      }
    })();
    return () => { active = false; };
  }, [account.id, retry]);

  const money = (amount: number, currency: string | null) => currency ? fmtCurrency(amount, currency) : `${amount.toLocaleString()} (currency not recorded)`;
  const shown = totals.id === account.id ? totals : { status: 'loading' as const, lines: [] };

  return (
    <div className="space-y-3 text-sm">
      <DetailRow label="Name" value={account.name} />
      <DetailRow label="Bot Code" value={account.bot_code || '—'} />
      <DetailRow label="Slug" value={account.slug || '—'} />
      <DetailRow label="Account Type" value={accountType} />
      <DetailRow label="Flow Type" value={account.flow_type || '—'} />
      <DetailRow label="Country" value={account.country_code || '—'} />
      <DetailRow label="Phone" value={account.phone || '—'} />
      <DetailRow label="Business contact email" value={account.email || 'Not provided'} />
      <DetailRow label="Created" value={fmtDateTime(account.created_at)} />

      <section aria-label="Totals" className="mt-4 rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
        <p className="mb-2 text-xs font-semibold uppercase text-gray-500">Totals</p>
        {shown.status === 'loading' && <p role="status">Loading totals…</p>}
        {shown.status === 'error' && (
          <p role="alert">Couldn't load totals. <button type="button" className="underline" onClick={() => setRetry(n => n + 1)}>Retry</button></p>
        )}
        {shown.status === 'ready' && shown.lines.length === 0 && <p>No payments yet.</p>}
        {shown.status === 'ready' && shown.lines.map(t => (
          <div key={t.currency ?? 'none'} data-testid="totals-line" className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <DetailRow label="Collections" value={money(t.collections, t.currency)} />
            <DetailRow label="Refunds" value={money(t.refunds, t.currency)} />
            <DetailRow label="Waaiio fees" value={money(t.waaiio_fees, t.currency)} />
            <DetailRow label="Provider fees" value={money(t.provider_fees, t.currency)} />
          </div>
        ))}
      </section>

      <section aria-label="Admins and finance only" className="mt-4 rounded-lg border border-dashed border-gray-300 p-4 dark:border-gray-600">
        {ADMINS_AND_FINANCE.map(label => <DetailRow key={label} label={label} value="Admins and finance only" />)}
      </section>
    </div>
  );
}
