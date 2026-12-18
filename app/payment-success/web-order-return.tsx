'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

/** WS-R1: how long the page waits before offering the link by hand. */
export const VIEW_ORDER_LINK_DELAY_MS = 5_000;
/** A confirmed payment moves on to the order page after this brief pause (the summary stays readable). */
export const REDIRECT_DELAY_MS = 1_500;

/**
 * Web-shop return (#1201 step 2, WS-R1): once the payment is reconciled, go to /order/<id>.
 * "View my order" appears after 5 seconds in case the move does not happen.
 */
export function WebOrderReturn({ orderId, confirmed }: { orderId: string; confirmed: boolean }) {
  const router = useRouter();
  // Not confirmed yet (no move): the link is offered at once.
  const [showLink, setShowLink] = useState(!confirmed);

  useEffect(() => {
    const linkTimer = setTimeout(() => setShowLink(true), VIEW_ORDER_LINK_DELAY_MS);
    const moveTimer = confirmed ? setTimeout(() => router.replace(`/order/${orderId}`), REDIRECT_DELAY_MS) : undefined;
    return () => {
      clearTimeout(linkTimer);
      if (moveTimer) clearTimeout(moveTimer);
    };
  }, [orderId, confirmed, router]);

  return (
    <div aria-live="polite">
      {showLink && (
        <a
          href={`/order/${orderId}`}
          className="mt-4 inline-flex items-center justify-center gap-2 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white transition hover:bg-purple-700"
        >
          View my order
        </a>
      )}
    </div>
  );
}
