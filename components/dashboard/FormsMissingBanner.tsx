'use client';

import { useEffect, useState } from 'react';

/** A Reconnect's form work finishes minutes after the page shows it, and the retry or support later still:
 * check again every 2 minutes for 30 minutes (from page load or the last Reconnect), and whenever the tab is
 * shown again. */
export const FORMS_MISSING_POLL_MS = 2 * 60 * 1000;
export const FORMS_MISSING_POLLS = 15;
const REFRESH_EVENT = 'waaiio:forms-missing-refresh';

/** Called after a Reconnect on this page: every banner checks again at once and polls for another 30 minutes. */
export function refreshFormsMissing(): void {
  window.dispatchEvent(new Event(REFRESH_EVENT));
}

/** #1336 F9, S14: the Owner-approved words, exactly. */
export const FORMS_MISSING_WORDS = "Some of your WhatsApp forms couldn't be set up again after your number was reconnected. Our team has been told and will finish them.";

/**
 * Shown on the WhatsApp page and the Forms page while any WhatsApp form is still not set up again after a
 * Reconnect moved the shop's own number to a new Meta account. The server works it out each time (S10a), so the
 * banner clears by itself once support or the retry has finished them all, and appears after a Reconnect made on
 * this page. Nothing is shown while loading or on an error.
 */
export function FormsMissingBanner({ businessId, className = '' }: { businessId: string; className?: string }) {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    setMissing(false);
    const check = () => {
      fetch(`/api/whatsapp/forms-missing?businessId=${encodeURIComponent(businessId)}`, { cache: 'no-store' })
        .then(res => (res.ok ? res.json() : null))
        .then(body => { if (live) setMissing(body?.missing === true); })
        .catch(() => {});
    };
    const start = () => {
      clearInterval(timer);
      let polls = 0;
      check();
      timer = setInterval(() => {
        if (++polls >= FORMS_MISSING_POLLS) clearInterval(timer);
        if (document.visibilityState === 'visible') check();
      }, FORMS_MISSING_POLL_MS);
    };
    const onShow = () => { if (document.visibilityState === 'visible') check(); };
    start();
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener(REFRESH_EVENT, start);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener(REFRESH_EVENT, start);
    };
  }, [businessId]);
  if (!missing) return null;
  return (
    <div role="status" className={`rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200 ${className}`}>
      {FORMS_MISSING_WORDS}
    </div>
  );
}
