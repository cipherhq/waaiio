'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  REPLY_TOP_UP_LABEL, REPLY_TOP_UP_PATH, REPLY_UPGRADE_LABEL, REPLY_UPGRADE_PATH,
} from '@/lib/messaging/reply-links';

/** What /api/messaging/reply-usage returns (R-D1, R-D2). */
export interface ReplyUsage {
  active: boolean;
  title?: string;
  line?: string | null;
  /** Price, credit and never-counted rows (R-D1, R-P7), worded by the route. */
  rows?: string[];
  info?: string;
  banner?: { level: '80' | '100' | 'no_credit'; text: string } | null;
  used?: number;
  included?: number;
}

/** The shop's fair-use replies; null until loaded, and on any error (the card and banner then stay hidden). */
export function useReplyUsage(businessId: string | undefined): ReplyUsage | null {
  const [usage, setUsage] = useState<ReplyUsage | null>(null);
  useEffect(() => {
    if (!businessId) return;
    let live = true;
    fetch(`/api/messaging/reply-usage?businessId=${encodeURIComponent(businessId)}`)
      .then(res => (res.ok ? res.json() : null))
      .then(data => { if (live) setUsage(data as ReplyUsage | null); })
      .catch(() => { if (live) setUsage(null); });
    return () => { live = false; };
  }, [businessId]);
  return usage;
}

/** The 80%, 100% or credit-empty banner, with the Top up and Upgrade buttons the emails carry (R-D3). */
export function ReplyUsageBanner({ usage }: { usage: ReplyUsage | null }) {
  const banner = usage?.active ? usage.banner : null;
  if (!banner) return null;
  const urgent = banner.level !== '80';
  return (
    <div
      role={urgent ? 'alert' : 'status'}
      className={`mb-4 flex flex-col gap-3 rounded-xl border px-5 py-4 sm:flex-row sm:items-center sm:justify-between ${
        urgent ? 'border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-900/20' : 'border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-900/20'
      }`}
    >
      <p className={`text-sm ${urgent ? 'text-red-900 dark:text-red-200' : 'text-amber-900 dark:text-amber-200'}`}>{banner.text}</p>
      <div className="flex shrink-0 gap-2">
        <Link href={REPLY_TOP_UP_PATH} className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90">
          {REPLY_TOP_UP_LABEL}
        </Link>
        <Link href={REPLY_UPGRADE_PATH} className="rounded-lg border border-brand px-4 py-2 text-sm font-medium text-brand hover:bg-brand/5">
          {REPLY_UPGRADE_LABEL}
        </Link>
      </div>
    </div>
  );
}

/** Billing page card "WhatsApp replies this month" (R-D1). Hidden while counting is off or the shop pays Meta itself. */
export function ReplyUsageCard({ usage }: { usage: ReplyUsage | null }) {
  if (!usage?.active || !usage.line) return null;
  const pct = usage.included ? Math.min(100, Math.round(((usage.used ?? 0) / usage.included) * 100)) : 0;
  return (
    <section aria-labelledby="reply-usage-title" className="mb-6 rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-700 dark:bg-gray-800">
      <h2 id="reply-usage-title" className="text-base font-semibold text-gray-900 dark:text-white">{usage.title}</h2>
      <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">{usage.line}</p>
      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700" aria-hidden="true">
        <div className={`h-full ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-brand'}`} style={{ width: `${pct}%` }} />
      </div>
      {!!usage.rows?.length && (
        <ul className="mt-3 space-y-1 text-sm text-gray-700 dark:text-gray-300">
          {usage.rows.map(row => <li key={row}>{row}</li>)}
        </ul>
      )}
      <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">{usage.info}</p>
      {usage.banner && <div className="mt-4"><ReplyUsageBanner usage={usage} /></div>}
    </section>
  );
}
