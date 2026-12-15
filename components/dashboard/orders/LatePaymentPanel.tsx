'use client';

import { useCallback, useEffect, useState } from 'react';

/**
 * Late payment part 4 (L4): the order panel (F37, LW11) with Acknowledge (F38).
 * Renders nothing when the order has no late or payment-review case. The text comes
 * from the server, so the custody never reaches the browser. A resolved case has no
 * text, only its status.
 */
type Panel = { text: string | null; status: string | null; canAcknowledge: boolean; acknowledged: boolean };

export function LatePaymentPanel({ businessId, orderId }: { businessId: string; orderId: string }) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/late-payment?businessId=${encodeURIComponent(businessId)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data?.error === 'string' ? data.error : 'Could not load the payment details');
        return;
      }
      setError(null);
      setPanel((data?.panel as Panel | null) ?? null);
    } catch {
      setError('Could not load the payment details');
    }
  }, [businessId, orderId]);

  useEffect(() => { void load(); }, [load]);

  async function acknowledge() {
    setBusy(true);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/late-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId }),
      });
      const data = await res.json().catch(() => ({}));
      // Reload only after a success: a reload would clear the refusal before the shop sees it.
      if (res.ok) await load();
      else setError(typeof data?.error === 'string' ? data.error : 'Could not acknowledge. Please try again.');
    } catch {
      setError('Could not acknowledge. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (!panel && !error) return null;
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-6" data-testid="late-payment-panel">
      <h2 className="text-sm font-semibold text-gray-900">Payment</h2>
      {panel?.text && <p className="mt-2 text-sm text-gray-800">{panel.text}</p>}
      {panel?.status && (
        <span className="mt-3 inline-flex rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-700">{panel.status}</span>
      )}
      {panel?.canAcknowledge && (
        <button
          type="button"
          onClick={acknowledge}
          disabled={busy}
          className="mt-3 w-full rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
        >
          Acknowledge
        </button>
      )}
      {panel?.acknowledged && <p className="mt-3 text-xs text-gray-500">Acknowledged</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
    </div>
  );
}
