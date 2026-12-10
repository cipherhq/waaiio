'use client';

import { useEffect, useState } from 'react';

/** #1336 F9, S14: the Owner-approved words, exactly. */
export const FORMS_MISSING_WORDS = "Some of your WhatsApp forms couldn't be set up again after your number was reconnected. Our team has been told and will finish them.";

/**
 * Shown on the WhatsApp page and the Forms page while any WhatsApp form is still not set up again after a
 * Reconnect moved the shop's own number to a new Meta account. The server works it out each time (S10a), so the
 * banner clears by itself once support or the retry has finished them all. Nothing is shown while loading or on
 * an error.
 */
export function FormsMissingBanner({ businessId, className = '' }: { businessId: string; className?: string }) {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let live = true;
    setMissing(false);
    fetch(`/api/whatsapp/forms-missing?businessId=${encodeURIComponent(businessId)}`, { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .then(body => { if (live) setMissing(body?.missing === true); })
      .catch(() => {});
    return () => { live = false; };
  }, [businessId]);
  if (!missing) return null;
  return (
    <div role="status" className={`rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200 ${className}`}>
      {FORMS_MISSING_WORDS}
    </div>
  );
}
