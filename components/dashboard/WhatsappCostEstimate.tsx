'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { formatMinor } from '@/components/dashboard/SmsEstimate';

/** Estimate returned by /api/broadcasts/whatsapp-estimate. */
interface WhatsappEstimateData {
  estimate: {
    currency: string;
    perMessageMinor: number;
    recipients: number;
    totalMinor: number;
  } | null;
  balances: Array<{ currency: string; availableMinor: number }>;
  recipients: number;
  /** Whether the messaging financial gate is on (balance actually enforced at send). */
  gateOn: boolean;
}

/**
 * Balance + pre-send cost estimate for a WhatsApp broadcast (#1358). Shown to a
 * SHARED-number merchant, whose sends draw on Waaiio messaging credit at the
 * business-country rate (M461). A merchant on their OWN number is billed by Meta
 * directly, so they see a short note and no numbers. Informational only — it
 * never blocks sending; the balance is enforced at send time, not here (r1 D2).
 */
export function WhatsappCostEstimate({ businessId, phones, category, ownNumber }: {
  businessId: string;
  phones: string[];
  category: 'marketing' | 'utility';
  /** True = sends from the merchant's own WhatsApp number (Meta bills them). */
  ownNumber: boolean;
}) {
  const [data, setData] = useState<WhatsappEstimateData | null>(null);
  const [error, setError] = useState(false);
  const phoneKey = phones.join(',');

  useEffect(() => {
    if (ownNumber) return;
    let cancelled = false;
    setError(false);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/broadcasts/whatsapp-estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ business_id: businessId, phones, category }),
        });
        const next = await res.json().catch(() => null);
        if (cancelled) return;
        if (res.ok && next && Array.isArray(next.balances)) { setData(next as WhatsappEstimateData); setError(false); }
        else { setData(null); setError(true); }
      } catch {
        if (!cancelled) { setData(null); setError(true); }
      }
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
    // phones compared by value via phoneKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessId, phoneKey, category, ownNumber]);

  if (ownNumber) {
    return (
      <div role="status" className="mt-3 rounded-lg bg-gray-50 dark:bg-gray-700/50 p-3 text-sm text-gray-600 dark:text-gray-300">
        Messages are billed to your own WhatsApp account by Meta, so they don&apos;t use your Waaiio messaging credit.
      </div>
    );
  }

  if (error) return <p role="alert" className="mt-3 text-xs text-red-600 dark:text-red-400">We couldn&apos;t work out the cost right now. You can still send.</p>;
  if (!data) return <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">Working out your balance and the cost…</p>;

  const est = data.estimate;
  // Balance is only enforced at send when the gate is on; otherwise a shortfall warning would mislead.
  const balanceFor = (currency: string) => data.balances.find(b => b.currency === currency)?.availableMinor ?? 0;
  const short = !!est && data.gateOn && est.totalMinor > balanceFor(est.currency);

  return (
    <div role="status" className="mt-3 rounded-lg bg-gray-50 dark:bg-gray-700/50 p-3 text-sm text-gray-700 dark:text-gray-300 space-y-1">
      {data.balances.length > 0 ? (
        <p>
          <span className="text-gray-500 dark:text-gray-400">Messaging balance:</span>{' '}
          <strong>{data.balances.map(b => formatMinor(b.availableMinor, b.currency)).join(' · ')}</strong>
        </p>
      ) : (
        <p className="text-gray-500 dark:text-gray-400">You don&apos;t have any messaging credit yet.</p>
      )}

      {data.recipients > 0 && est && (
        <p>
          Estimated cost to send to {est.recipients} {est.recipients === 1 ? 'person' : 'people'}: up to{' '}
          <strong>{formatMinor(est.totalMinor, est.currency)}</strong> <span className="text-gray-500 dark:text-gray-400">(estimated)</span>
        </p>
      )}

      {data.recipients > 0 && !est && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          We don&apos;t have messaging pricing for your country yet, so we can&apos;t estimate the cost.
        </p>
      )}

      {short && (
        <p className="text-amber-700 dark:text-amber-400">
          This may be more than your balance. You can still send — only the messages your credit covers will go out.{' '}
          <Link href="/dashboard/billing" className="underline font-medium">Top up</Link> to be sure everyone gets it.
        </p>
      )}
    </div>
  );
}
