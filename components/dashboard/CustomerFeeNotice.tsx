'use client';

/**
 * The "payment fee is off" notice on the dashboard home (F56, S30).
 *
 * The server decides whether it is shown at all: the country, the money route, the shop's tax
 * setting, whether the switch is off and has never been on, and whether the owner has closed it
 * are all weighed in one place and arrive as `showNotice`. If anything cannot be read, the route
 * answers `showNotice: false` and nothing appears, leaving the rest of the page untouched.
 *
 * It follows `AISetupCard`, the small notice beside it, for shape and placement. The one
 * difference is deliberate: the AI card and `PayoutBanner` close per browser, while "Not now"
 * here has to close for good, on every device, so it is saved on the business rather than in
 * this browser's storage.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useDashboard } from './DashboardProvider';
import { saveBusinessMetadata } from '@/lib/business-metadata/save';
import { formatCurrencyCode } from '@/lib/constants';
import { CUSTOMER_FEE_NOTICE, type CustomerFeeExample } from '@/lib/payments/customerFeeShop';

interface Answer {
  showNotice?: boolean;
  example?: CustomerFeeExample | null;
  money?: { currency: string; unitsPerMajor: number } | null;
}

/** Kept out of the component so the quiet failure is still visible to whoever has to debug it. */
function logFailedDismissal(error: Error) {
  if (typeof console !== 'undefined') {
    console.warn('[CUSTOMER-FEE-NOTICE] dismissal not saved; it will show again', error.message);
  }
}

export function CustomerFeeNotice() {
  const { business, isImpersonating } = useDashboard();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [closed, setClosed] = useState(false);

  useEffect(() => {
    // Never shown to staff looking at a shop's dashboard (F56): it offers to change the shop's
    // own money setting, which is the owner's decision to make.
    if (isImpersonating) return;
    const controller = new AbortController();
    fetch(`/api/businesses/${business.id}/customer-fee`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const body = (await response.json()) as Answer;
        if (!controller.signal.aborted) setAnswer(body);
      })
      // Cannot tell: no notice, and the rest of the page is unaffected (F56).
      .catch(() => { /* ignore */ });
    return () => controller.abort();
  }, [business.id, isImpersonating]);

  async function notNow() {
    // Closes at once either way. If the save fails it is closed for now and comes back on the
    // next visit, which is what F56 asks for, so there is nothing to tell the owner here.
    //
    // `saveBusinessMetadata` is the repository's own helper for this: it POSTs with the shop id,
    // which is what /api/business/metadata accepts and checks ownership against, and it reports
    // a failed save instead of swallowing it. Writing the request by hand sent a PUT with no
    // shop id, so every dismissal was a 405 and the notice came back forever — raised by review
    // on PR #1591.
    setClosed(true);
    // The button the owner just pressed is about to leave the page. Without this, focus falls to
    // the body and a keyboard user is back at the top of the document with no idea why. Focus
    // moves to the page's own main landmark instead, the nearest container that survives.
    // Accessibility finding, review of PR #1591.
    const main = typeof document !== 'undefined' ? document.querySelector('main') : null;
    if (main) { main.setAttribute('tabindex', '-1'); main.focus?.(); }
    const { error } = await saveBusinessMetadata(business.id, {
      set: { customer_fee_notice_dismissed: true },
    });
    if (error) {
      // Closed for this visit only; it returns on the next, which is what F56 asks for. There is
      // nothing to tell the owner, so this is the one place the failure is deliberately quiet.
      logFailedDismissal(error);
    }
  }

  if (closed || !answer?.showNotice) return null;
  const { example, money } = answer;
  if (!example || !money) return null;

  const fee = formatCurrencyCode(example.customerFeeMinor / money.unitsPerMajor, money.currency);
  const sale = formatCurrencyCode(example.goodsMinor / money.unitsPerMajor, money.currency);

  return <div className="flex items-center gap-3 rounded-lg border border-purple-200 bg-purple-50 px-4 py-3">
    <svg aria-hidden="true" className="h-4 w-4 shrink-0 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
    <p className="flex-1 text-xs text-purple-900">
      <span className="font-semibold">{CUSTOMER_FEE_NOTICE.title}</span>{' '}
      {CUSTOMER_FEE_NOTICE.body(fee, sale)}
    </p>
    {/* One tap opens the section, already unfolded. It switches nothing on by itself: the
        example and the tick still come first (F56, F2, F3). */}
    <Link
      href="/dashboard/settings?tab=payments&section=customer-fee"
      className="shrink-0 rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-purple-700"
    >
      {CUSTOMER_FEE_NOTICE.turnOn}
    </Link>
    <button type="button" onClick={notNow} className="shrink-0 text-xs font-medium text-purple-700 hover:underline">
      {CUSTOMER_FEE_NOTICE.notNow}
    </button>
  </div>;
}
