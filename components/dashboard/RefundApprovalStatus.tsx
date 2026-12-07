'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';

/**
 * The approval status of the latest refund of a payment (refund fix PR 5):
 * N22 "Waiting for approval" while Waaiio's approval is pending, N30 "Not
 * approved" after a decline. Nothing otherwise. Read from refunds.status (the
 * shop owner's own rows, RLS), never inferred.
 */
export function RefundApprovalStatus({ businessId, paymentId, orderId, refreshKey }: {
  businessId: string; paymentId?: string | null; orderId?: string | null; refreshKey?: unknown;
}) {
  const [status, setStatus] = useState<'awaiting_approval' | 'declined' | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      let ids: string[] = paymentId ? [paymentId] : [];
      if (!paymentId && orderId) {
        // An order can have more than one payment: the latest refund across all of them.
        const { data } = await supabase.from('payments').select('id')
          .eq('business_id', businessId).eq('order_id', orderId).in('status', ['success', 'refunded']);
        ids = ((data ?? []) as { id: string }[]).map(p => p.id);
      }
      if (ids.length === 0) { if (!cancelled) setStatus(null); return; }
      const { data: latest } = await supabase.from('refunds').select('status')
        .eq('business_id', businessId).in('payment_id', ids)
        .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle();
      const s = latest?.status as string | undefined;
      if (!cancelled) setStatus(s === 'awaiting_approval' || s === 'declined' ? s : null);
    })();
    return () => { cancelled = true; };
  }, [businessId, paymentId, orderId, refreshKey]);

  if (status === 'awaiting_approval') {
    return <p data-testid="refund-status-waiting" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-center text-xs font-medium text-amber-800">Waiting for approval</p>;
  }
  if (status === 'declined') {
    return <p data-testid="refund-status-declined" className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-center text-xs font-medium text-red-700">Not approved</p>;
  }
  return null;
}
